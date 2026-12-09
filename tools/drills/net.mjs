#!/usr/bin/env node
// The drill networks on the test bed: a "public internet" bridge, home routers that NAT to it, a
// carrier-grade NAT (two NATs in series at an underlay MTU of 1,340) and a symmetric NAT, plus netem on a guest.
//
//   net.mjs up                      create or repair every bridge, the CGNAT router and the NAT table (root)
//   net.mjs down                    remove them again (root); test-bed.sh clean calls it
//   net.mjs status                  print the bridges and whether each exists
//   net.mjs netem <guest> --delay 60ms --loss 1%   delay and drop the guest's outgoing packets
//   net.mjs netem <guest> --clear
//
// Incus manages every bridge but br-cgnat (addresses, DHCP, DNS); NAT and isolation live in one nftables table of
// our own, ip fastploy_drill, loaded atomically with nft -f, so Incus's and Tailscale's tables are never touched.
// The NAT routers' public addresses sit on the host, so a NAT'd guest reaches public guests and the internet, a
// public guest never opens a connection into a NAT'd network, and two NAT'd networks reach each other only through
// a public guest (the hub), as the mesh needs. br-cgnat's router is a network namespace, so its traffic is
// masqueraded twice: by the namespace into br-nat-c, then by the host.
import { readFile, rename, rm, writeFile } from "node:fs/promises";
import { parseArgs } from "node:util";
import { run, runMain, UsageError } from "./host.mjs";

export const bridges = [
    { name: "br-pub", gateway: "198.18.0.1", role: "public" },
    { name: "br-nat-a", gateway: "192.168.50.1", role: "nat", publicAddress: "198.18.0.250" },
    { name: "br-nat-b", gateway: "192.168.60.1", role: "nat", publicAddress: "198.18.0.251" },
    { name: "br-nat-c", gateway: "192.168.80.1", role: "nat", publicAddress: "198.18.0.252" },
    { name: "br-sym", gateway: "192.168.70.1", role: "symmetric", publicAddress: "198.18.0.253" },
    { name: "br-cgnat", gateway: "100.64.10.1", role: "cgnat", behind: "br-nat-c", uplink: "192.168.80.2", mtu: 1340 },
];

const usage = `Usage:
  net.mjs up | down | status
  net.mjs netem <guest> [--delay <ms>ms] [--loss <percent>%] | --clear`;

const cgnatNamespace = "fpd-cgnat";
const cgnatDhcpUnit = "fastploy-drill-cgnat-dhcp";
const nftTable = "fastploy_drill";

const subnetOf = (gateway) => `${gateway.split(".").slice(0, 3).join(".")}.0/24`;
const prefixOf = (gateway) => gateway.split(".").slice(0, 3).join(".");

/** The Incus configuration of a managed bridge: our table does the NAT, Incus does addresses, DHCP and DNS. */
export function incusBridgeConfig(bridge) {
    const prefix = prefixOf(bridge.gateway);
    return {
        "ipv4.address": `${bridge.gateway}/24`,
        "ipv4.nat": "false",
        "ipv4.dhcp.ranges": `${prefix}.10-${prefix}.200`,
        "ipv6.address": "none",
    };
}

/** The NAT and isolation rules of every bridge, as one file for nft -f that replaces the table atomically. */
export function renderRuleset(list = bridges) {
    const quoted = (names) => `{ ${names.map((name) => `"${name}"`).join(", ")} }`;
    const managed = list.filter((bridge) => bridge.role !== "cgnat");
    const natted = managed.filter((bridge) => bridge.publicAddress);
    const pub = managed.find((bridge) => bridge.role === "public");
    const all = quoted(list.map((bridge) => bridge.name));
    const isolation = natted.map((bridge) => {
        const others = natted.filter((other) => other !== bridge).map((other) => other.name);
        return `\t\tiifname "${bridge.name}" oifname ${quoted(others)} drop`;
    });
    const snat = natted.map((bridge) => {
        const flags = bridge.role === "symmetric" ? " random,fully-random" : "";
        return `\t\tip saddr ${subnetOf(bridge.gateway)} oifname "${pub.name}" snat to ${bridge.publicAddress}${flags}`;
    });
    const sources = quoted(list.map((bridge) => subnetOf(bridge.gateway))).replaceAll('"', "");
    return [
        `table ip ${nftTable}`,
        `delete table ip ${nftTable}`,
        `table ip ${nftTable} {`,
        "\tchain forward {",
        "\t\ttype filter hook forward priority filter - 10; policy accept;",
        "\t\t# Drill guests never reach the tailnet.",
        `\t\tiifname ${all} oifname "tailscale0" drop`,
        "\t\tct state established,related accept",
        "\t\t# Nothing opens a connection into a NAT'd network, from the public bridge or from another home.",
        `\t\tiifname "${pub.name}" oifname ${quoted(natted.map((bridge) => bridge.name))} drop`,
        ...isolation,
        "\t}",
        "\tchain postrouting {",
        "\t\ttype nat hook postrouting priority srcnat - 10; policy accept;",
        ...snat,
        "\t\t# Every bridge reaches the internet through the host's uplink, never through the tailnet.",
        `\t\tip saddr ${sources} oifname != ${quoted([...list.map((bridge) => bridge.name), "tailscale0"])} masquerade`,
        "\t}",
        "}",
        "",
    ].join("\n");
}

/** The commands that build the CGNAT router namespace between br-cgnat and br-nat-c. */
export function cgnatCommands(bridge = bridges.find((entry) => entry.role === "cgnat")) {
    const ns = ["ip", "netns", "exec", cgnatNamespace];
    const behind = bridges.find((entry) => entry.name === bridge.behind);
    return [
        ["ip", "netns", "add", cgnatNamespace],
        ["ip", "link", "add", bridge.name, "type", "bridge"],
        ["ip", "link", "set", "dev", bridge.name, "mtu", String(bridge.mtu), "up"],
        ["ip", "link", "add", "fpd-cg-up", "type", "veth", "peer", "name", "wan", "netns", cgnatNamespace],
        ["ip", "link", "set", "dev", "fpd-cg-up", "master", behind.name, "up"],
        [
            "ip",
            "link",
            "add",
            "fpd-cg-in",
            "mtu",
            String(bridge.mtu),
            "type",
            "veth",
            "peer",
            "name",
            "lan",
            "netns",
            cgnatNamespace,
        ],
        ["ip", "link", "set", "dev", "fpd-cg-in", "master", bridge.name, "up"],
        [...ns, "ip", "addr", "add", `${bridge.uplink}/24`, "dev", "wan"],
        [...ns, "ip", "addr", "add", `${bridge.gateway}/24`, "dev", "lan"],
        [...ns, "ip", "link", "set", "dev", "lo", "up"],
        [...ns, "ip", "link", "set", "dev", "wan", "up"],
        [...ns, "ip", "link", "set", "dev", "lan", "up"],
        [...ns, "ip", "route", "add", "default", "via", behind.gateway],
        [...ns, "sysctl", "-qw", "net.ipv4.ip_forward=1"],
        [
            ...ns,
            "nft",
            `add table ip cgnat; add chain ip cgnat post { type nat hook postrouting priority srcnat; }; add rule ip cgnat post oifname "wan" masquerade`,
        ],
    ];
}

/** The DHCP server of br-cgnat, in the router namespace, as a transient systemd unit. */
export function cgnatDhcpCommand(bridge = bridges.find((entry) => entry.role === "cgnat")) {
    const prefix = prefixOf(bridge.gateway);
    const behind = bridges.find((entry) => entry.name === bridge.behind);
    return [
        "systemd-run",
        `--unit=${cgnatDhcpUnit}`,
        "--collect",
        "ip",
        "netns",
        "exec",
        cgnatNamespace,
        "dnsmasq",
        "--keep-in-foreground",
        "--conf-file=/dev/null",
        "--port=0",
        "--interface=lan",
        "--bind-interfaces",
        `--dhcp-range=${prefix}.10,${prefix}.200,255.255.255.0,12h`,
        `--dhcp-option=option:router,${bridge.gateway}`,
        `--dhcp-option=option:dns-server,${behind.gateway}`,
        `--dhcp-option=option:mtu,${bridge.mtu}`,
        "--dhcp-leasefile=/run/fastploy-drill-cgnat.leases",
    ];
}

const succeeds = (command, args) =>
    run(command, args).then(
        () => true,
        () => false,
    );

async function ensureManagedBridge(bridge, changes) {
    const wanted = incusBridgeConfig(bridge);
    if (!(await succeeds("incus", ["network", "show", bridge.name]))) {
        await run("incus", ["network", "create", bridge.name, ...Object.entries(wanted).map(([k, v]) => `${k}=${v}`)]);
        changes.push(`created bridge ${bridge.name}`);
        return;
    }
    for (const [key, value] of Object.entries(wanted)) {
        if ((await run("incus", ["network", "get", bridge.name, key])).trim() === value) continue;
        await run("incus", ["network", "set", bridge.name, `${key}=${value}`]);
        changes.push(`set ${bridge.name} ${key}=${value}`);
    }
}

async function ensurePublicAddresses(changes) {
    const pub = bridges.find((bridge) => bridge.role === "public");
    const present = JSON.parse(await run("ip", ["-j", "-4", "addr", "show", "dev", pub.name]))
        .flatMap((link) => link.addr_info)
        .map((info) => info.local);
    for (const address of bridges.map((bridge) => bridge.publicAddress).filter(Boolean)) {
        if (present.includes(address)) continue;
        await run("ip", ["addr", "add", `${address}/24`, "dev", pub.name]);
        changes.push(`added NAT address ${address} to ${pub.name}`);
    }
}

async function ensureCgnat(changes) {
    if (!(await succeeds("ip", ["netns", "exec", cgnatNamespace, "ip", "link", "show", "dev", "lan"]))) {
        await removeCgnat();
        for (const command of cgnatCommands()) await run(command[0], command.slice(1));
        changes.push("created the CGNAT router namespace and br-cgnat");
    }
    if (!(await succeeds("systemctl", ["is-active", "--quiet", cgnatDhcpUnit]))) {
        const command = cgnatDhcpCommand();
        await run(command[0], command.slice(1));
        changes.push("started DHCP on br-cgnat");
    }
}

async function removeCgnat() {
    await succeeds("systemctl", ["stop", cgnatDhcpUnit]);
    await succeeds("ip", ["netns", "del", cgnatNamespace]);
    await succeeds("ip", ["link", "del", "fpd-cg-up"]);
    await succeeds("ip", ["link", "del", "fpd-cg-in"]);
    await succeeds("ip", ["link", "del", bridges.find((bridge) => bridge.role === "cgnat").name]);
}

// The loaded ruleset is kept in /run, which a reboot empties together with the table, so an unchanged ruleset is
// not reloaded and `up` reports no change.
const loadedRuleset = "/run/fastploy-drill-net.nft";

async function ensureRuleset(changes) {
    const wanted = renderRuleset();
    const loaded = await readFile(loadedRuleset, "utf8").catch(() => "");
    if (loaded === wanted && (await succeeds("nft", ["list", "table", "ip", nftTable]))) return;
    // From a file: nft 1.0.9 (Ubuntu 24.04, a hosted CI VM) refuses to read a pipe as "-".
    const next = `${loadedRuleset}.next`;
    await writeFile(next, wanted);
    await run("nft", ["-f", next]);
    await rename(next, loadedRuleset);
    changes.push(`loaded nftables table ip ${nftTable}`);
}

async function up() {
    const changes = [];
    for (const bridge of bridges.filter((entry) => entry.role !== "cgnat")) await ensureManagedBridge(bridge, changes);
    await ensurePublicAddresses(changes);
    await ensureCgnat(changes);
    await ensureRuleset(changes);
    for (const change of changes) console.log(`changed: ${change}`);
    console.log(`net: ${changes.length} changes`);
    return 0;
}

async function down() {
    await succeeds("nft", ["delete", "table", "ip", nftTable]);
    await rm(loadedRuleset, { force: true });
    await removeCgnat();
    for (const bridge of bridges.filter((entry) => entry.role !== "cgnat").reverse()) {
        await succeeds("incus", ["network", "delete", bridge.name]);
    }
    console.log("net: removed");
    return 0;
}

async function status() {
    for (const bridge of bridges) {
        const exists = await succeeds("ip", ["link", "show", bridge.name]);
        console.log(
            `${bridge.name.padEnd(9)} ${bridge.role.padEnd(9)} ${subnetOf(bridge.gateway).padEnd(16)} ${exists ? "up" : "missing"}`,
        );
    }
    return 0;
}

/** Parses `netem <guest> ...` into the tc arguments run inside the guest. */
export function parseNetem(args) {
    const { values, positionals } = parseArgs({
        args,
        allowPositionals: true,
        options: { delay: { type: "string" }, loss: { type: "string" }, clear: { type: "boolean" } },
    });
    if (positionals.length !== 1) throw new UsageError("netem takes exactly one guest.", usage);
    const [guest] = positionals;
    if (values.clear) {
        if (values.delay || values.loss) throw new UsageError("--clear takes no --delay or --loss.", usage);
        return { guest, tc: ["qdisc", "del", "dev", "eth0", "root"] };
    }
    if (!values.delay && !values.loss) throw new UsageError("netem needs --delay, --loss or --clear.", usage);
    if (values.delay && !/^\d{1,4}ms$/.test(values.delay))
        throw new UsageError("--delay is milliseconds, like 60ms.", usage);
    if (values.loss && !/^(\d{1,2}(\.\d+)?|100)%$/.test(values.loss))
        throw new UsageError("--loss is a percentage, like 1%.", usage);
    const netem = [...(values.delay ? ["delay", values.delay] : []), ...(values.loss ? ["loss", values.loss] : [])];
    return { guest, tc: ["qdisc", "replace", "dev", "eth0", "root", "netem", ...netem] };
}

async function netem(args) {
    const { guest, tc } = parseNetem(args);
    await run("incus", ["exec", guest, "--", "tc", ...tc]);
    console.log(`netem on ${guest}: ${tc.slice(5).join(" ") || "cleared"}`);
    return 0;
}

const commands = { up, down, status, netem };

export async function main([command, ...rest]) {
    if (!Object.hasOwn(commands, command)) throw new UsageError(`Unknown command ${command ?? "(none)"}.`, usage);
    if (command !== "netem" && rest.length > 0) throw new UsageError(`${command} takes no arguments.`, usage);
    return commands[command](rest);
}

if (import.meta.main) runMain(main);

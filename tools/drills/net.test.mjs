import { describe, expect, it } from "vitest";
import { UsageError } from "./host.mjs";
import {
    bridges,
    cgnatCommands,
    cgnatDhcpCommand,
    incusBridgeConfig,
    main,
    parseNetem,
    renderRuleset,
} from "./net.mjs";

describe("net.mjs bridges", () => {
    it("are the matrix of plan 4.2", () => {
        expect(bridges.map(({ name, gateway }) => `${name} ${gateway}`)).toEqual([
            "br-pub 198.18.0.1",
            "br-nat-a 192.168.50.1",
            "br-nat-b 192.168.60.1",
            "br-nat-c 192.168.80.1",
            "br-sym 192.168.70.1",
            "br-cgnat 100.64.10.1",
        ]);
    });

    it("leave NAT to the drill table and keep DHCP clear of the routers' addresses", () => {
        expect(incusBridgeConfig(bridges[0])).toEqual({
            "ipv4.address": "198.18.0.1/24",
            "ipv4.nat": "false",
            "ipv4.dhcp.ranges": "198.18.0.10-198.18.0.200",
            "ipv6.address": "none",
        });
    });
});

describe("net.mjs ruleset", () => {
    const ruleset = renderRuleset();

    it("replaces its own table atomically and nothing else", () => {
        expect(ruleset.split("\n").slice(0, 3)).toEqual([
            "table ip fastploy_drill",
            "delete table ip fastploy_drill",
            "table ip fastploy_drill {",
        ]);
        expect(ruleset).not.toMatch(/flush ruleset|table inet incus|table ip filter/);
    });

    it("gives each home router its own public address, and the symmetric NAT random ports", () => {
        expect(ruleset).toContain('ip saddr 192.168.50.0/24 oifname "br-pub" snat to 198.18.0.250\n');
        expect(ruleset).toContain('ip saddr 192.168.80.0/24 oifname "br-pub" snat to 198.18.0.252\n');
        expect(ruleset).toContain(
            'ip saddr 192.168.70.0/24 oifname "br-pub" snat to 198.18.0.253 random,fully-random\n',
        );
    });

    it("keeps guests out of the tailnet and out of NAT'd networks they did not call", () => {
        const forward = ruleset.slice(ruleset.indexOf("chain forward"), ruleset.indexOf("chain postrouting"));
        const lines = forward.split("\n").map((line) => line.trim());
        expect(
            lines.indexOf(
                'iifname { "br-pub", "br-nat-a", "br-nat-b", "br-nat-c", "br-sym", "br-cgnat" } oifname "tailscale0" drop',
            ),
        ).toBeLessThan(lines.indexOf("ct state established,related accept"));
        expect(lines).toContain('iifname "br-pub" oifname { "br-nat-a", "br-nat-b", "br-nat-c", "br-sym" } drop');
        expect(lines).toContain('iifname "br-nat-a" oifname { "br-nat-b", "br-nat-c", "br-sym" } drop');
        expect(ruleset).toMatch(/oifname != \{ [^}]*"tailscale0" \} masquerade/);
    });
});

describe("net.mjs CGNAT router", () => {
    it("masquerades a second time inside its namespace, at the underlay MTU", () => {
        const commands = cgnatCommands().map((command) => command.join(" "));
        expect(commands).toContain("ip link set dev br-cgnat mtu 1340 up");
        expect(commands).toContain("ip netns exec fpd-cgnat ip addr add 192.168.80.2/24 dev wan");
        expect(commands).toContain("ip netns exec fpd-cgnat ip route add default via 192.168.80.1");
        expect(commands.at(-1)).toMatch(/oifname "wan" masquerade$/);
        // `ip link set <name> up` misreads an interface called "up"; every link command names its device.
        for (const command of commands.filter((line) => line.includes(" link set ")))
            expect(command).toMatch(/ set dev /);
    });

    it("hands out addresses with the router, br-nat-c's DNS and the MTU", () => {
        expect(cgnatDhcpCommand()).toEqual(
            expect.arrayContaining([
                "--dhcp-range=100.64.10.10,100.64.10.200,255.255.255.0,12h",
                "--dhcp-option=option:router,100.64.10.1",
                "--dhcp-option=option:dns-server,192.168.80.1",
                "--dhcp-option=option:mtu,1340",
            ]),
        );
    });
});

describe("net.mjs netem", () => {
    it("delays and drops the guest's outgoing packets", () => {
        expect(parseNetem(["h1-nat-a", "--delay", "60ms", "--loss", "1%"])).toEqual({
            guest: "h1-nat-a",
            tc: ["qdisc", "replace", "dev", "eth0", "root", "netem", "delay", "60ms", "loss", "1%"],
        });
        expect(parseNetem(["h1-nat-a", "--clear"]).tc).toEqual(["qdisc", "del", "dev", "eth0", "root"]);
    });

    it.each([
        [["h1-nat-a"], /needs --delay, --loss or --clear/],
        [["--delay", "60ms"], /exactly one guest/],
        [["h1-nat-a", "--delay", "60"], /--delay is milliseconds/],
        [["h1-nat-a", "--loss", "150%"], /--loss is a percentage/],
        [["h1-nat-a", "--clear", "--delay", "60ms"], /--clear takes no/],
    ])("refuses %j", (args, message) => {
        expect(() => parseNetem(args)).toThrow(message);
    });

    it.each([[[]], [["flush"]], [["up", "now"]]])("refuses the command line %j", async (args) => {
        await expect(main(args)).rejects.toBeInstanceOf(UsageError);
    });
});

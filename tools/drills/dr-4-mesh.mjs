#!/usr/bin/env node
// The mesh drill: the mesh across the drill's NAT matrix, on Incus guests of the test bed.
//
//   node tools/drills/dr-4-mesh.mjs [test-bed host, default test-bed-1]
//
// Run it from a checkout with Go and Node 26. It builds the Agent for Linux, creates seven guests with the harness
// (tools/drills/guest.mjs): two public Servers on br-pub (the hub and a second one), two on br-nat-a (one home LAN),
// one each on br-nat-b, br-cgnat (two NATs in series, underlay MTU 1,340) and br-sym (`random,fully-random`). Each
// guest gets wg0's key, IPv4 forwarding (install step 3) and a container subnet of 10.42.0.0/16, whose first address
// stands in for a container (a dummy interface, and 10.42.0.0/16 routed to wg0, until the container network does it),
// and runs the mesh documents the control plane's planner (src/server/compute/mesh-planner.service.ts) writes for
// these Servers: `fastploy-agent boot mesh` applies each from disk. No control plane runs.
//
// It passes when every pair handshakes on the path the planner chose and reaches every other over wg0, at its mesh
// address and from container address to container address, a full-size packet crosses wg0 from behind the CGNAT
// without fragmentation, and moving the LAN pair off the hub (probe, move, LAN) loses no more than a second of a
// running ping or of a running iperf3. Every guest is destroyed at the end, also on failure, so the test bed is left
// as it was.
import { execFile } from "node:child_process";
import { generateKeyPairSync, randomBytes } from "node:crypto";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { promisify } from "node:util";
import { meshDocuments } from "../../src/server/compute/mesh-planner.service.ts";
import { run as runCommand, waitFor } from "./host.mjs";
import { handshookSince, longestStall, pingGaps } from "./measure.mjs";

const host = process.argv[2] ?? "test-bed-1";
const here = path.dirname(new URL(import.meta.url).pathname);
const run = `dr4-${randomBytes(3).toString("hex")}`;
const remote = `/root/${run}`;
const node = "/opt/fastploy-drill/node/bin/node";
const execute = promisify(execFile);

/** The Servers of the drill: each guest's bridge and whether the probe would find it public. */
const guests = [
    { name: "hub", bridge: "br-pub", public: true },
    { name: "pub2", bridge: "br-pub", public: true },
    { name: "a1", bridge: "br-nat-a" },
    { name: "a2", bridge: "br-nat-a" },
    { name: "b1", bridge: "br-nat-b" },
    { name: "c1", bridge: "br-cgnat" },
    { name: "s1", bridge: "br-sym" },
];

const guestNamed = (name) => guests.find((guest) => guest.name === name);
const keyOf = (name) => guestNamed(name).keys.public;

const log = (message) => console.log(`[${new Date().toISOString().slice(11, 19)}Z] ${message}`);
const fail = (message) => {
    throw new Error(message);
};

/** Waits until `check` holds, at most `timeoutMs`. */
const until = (what, check, options) => waitFor(what, async () => ((await check()) ? true : undefined), options);

/** A command as root on the test bed, through Tailscale SSH. */
const on = (command, { input } = {}) => runCommand("tailscale", ["ssh", `root@${host}`, command], { input });

const guestName = (name) => `${run}-${name}`;
const quote = (text) => `'${text.replaceAll("'", "'\\''")}'`;
/** A command in a guest, as root. */
const inGuest = (name, command, options) => on(`incus exec ${guestName(name)} -- sh -c ${quote(command)}`, options);

/** A WireGuard key pair, as `wg` prints them: X25519 in padded base64. */
function wireGuardKeys() {
    const { privateKey, publicKey } = generateKeyPairSync("x25519");
    const raw = (jwk, field) => Buffer.from(jwk[field], "base64url").toString("base64");
    return {
        private: raw(privateKey.export({ format: "jwk" }), "d"),
        public: raw(publicKey.export({ format: "jwk" }), "x"),
    };
}

async function setUp() {
    log(`building fastploy-agent for linux/amd64`);
    const build = await mkdtemp(path.join(os.tmpdir(), "dr-4-"));
    await execute("go", ["build", "-o", path.join(build, "fastploy-agent"), "./cmd/fastploy-agent"], {
        cwd: path.join(here, "../../agent"),
        env: { ...process.env, CGO_ENABLED: "0", GOOS: "linux", GOARCH: "amd64" },
    });
    const agent = await readFile(path.join(build, "fastploy-agent"));
    await rm(build, { recursive: true });
    await on(`mkdir -p ${remote} && cat > ${remote}/fastploy-agent && chmod 755 ${remote}/fastploy-agent`, {
        input: agent,
    });
    for (const file of ["guest.mjs", "host.mjs", "net.mjs"]) {
        await on(`cat > ${remote}/${file}`, { input: await readFile(path.join(here, file)) });
    }
    log(`creating ${guests.length} guests (job ${run})`);
    await Promise.all(
        guests.map(async (guest) => {
            const created = JSON.parse(
                await on(
                    `cd ${remote} && ${node} guest.mjs create ${guestName(guest.name)} --bridge ${guest.bridge} --job ${run}`,
                ),
            );
            guest.address = created.address;
        }),
    );
    log(guests.map((guest) => `${guest.name} ${guest.address} (${guest.bridge})`).join(", "));
    await packages();
    await Promise.all(guests.map(prepare));
}

/**
 * iperf3 and wireguard-tools in every guest. Guests behind the CGNAT reach no package mirror, so the hub,
 * on the public bridge, downloads them once and every guest installs the same files with dpkg.
 */
async function packages() {
    await inGuest(
        "hub",
        "export DEBIAN_FRONTEND=noninteractive; apt-get update -qq && apt-get install -y -qq --download-only iperf3 wireguard-tools >/dev/null",
    );
    await on(
        `mkdir -p ${remote}/debs && incus file pull -q -r ${guestName("hub")}/var/cache/apt/archives ${remote}/debs/`,
    );
    log(`packages: ${(await on(`ls ${remote}/debs/archives | grep deb$ | tr '\n' ' '`)).trim()}`);
}

/** The guest's packages, the Agent, IPv4 forwarding, and wg0's key. */
async function prepare(guest) {
    await on(`incus file push -q -r ${remote}/debs/archives ${guestName(guest.name)}/root/`);
    await inGuest(
        guest.name,
        "DEBIAN_FRONTEND=noninteractive dpkg -i /root/archives/*.deb >/dev/null && rm -rf /root/archives",
    );
    await on(`incus file push -q ${remote}/fastploy-agent ${guestName(guest.name)}/usr/local/bin/fastploy-agent`);
    await inGuest(
        guest.name,
        "echo net.ipv4.ip_forward=1 > /etc/sysctl.d/90-fastploy.conf && sysctl -q -p /etc/sysctl.d/90-fastploy.conf",
    );
    guest.keys = wireGuardKeys();
    await inGuest(guest.name, "umask 077; mkdir -p /var/lib/fastploy/mesh && cat > /var/lib/fastploy/mesh/wg.key", {
        input: `${guest.keys.private}\n`,
    });
}

/**
 * The planner's view of the guests: names for IDs, the drill's mesh /24, the probe's verdict, the LAN addresses and a
 * /23 of 10.42.0.0/16 each for its containers.
 */
function meshServers(view = {}) {
    return guests.map((guest, index) => ({
        id: guest.name,
        name: guest.name,
        meshAddress: `10.192.99.${index + 1}/24`,
        publicKey: guest.keys.public,
        ...reachabilityOf(guest, view),
        lan: guest.address.startsWith("192.168.") ? [`${guest.address}/24`] : [],
        containerSubnet: `10.42.${2 * index}.0/23`,
        hubCapable: !view.notHub?.includes(guest.name),
    }));
}

/** What the probe finds: a guest on the public bridge PUBLIC at its address, unless the view has it seen as NAT. */
function reachabilityOf(guest, view) {
    if (!guest.public || view.nat?.includes(guest.name)) return { reachability: "NAT", publicEndpoint: null };
    return { reachability: "PUBLIC", publicEndpoint: `${guest.address}:51820` };
}

const meshAddressOf = (name) =>
    meshServers()
        .find((server) => server.name === name)
        .meshAddress.split("/")[0];

/** The address that stands in for a container on the guest: the first of its container subnet. */
const containerAddressOf = (name) =>
    meshServers()
        .find((server) => server.name === name)
        .containerSubnet.replace(/0\/23$/, "1");

/** The guest's stand-in container address, and the container subnets routed to wg0, once wg0 is up. */
async function addContainer(guest) {
    await inGuest(
        guest.name,
        `ip link add fp-c0 type dummy && ip address add ${containerAddressOf(guest.name)}/32 dev fp-c0 && ` +
            "ip link set fp-c0 up && ip route replace 10.42.0.0/16 dev wg0",
    );
}

/** The networks a guest's applied document has it forward over wg0, as "from . to". */
async function forwardOf(name) {
    const state = JSON.parse(await inGuest(name, "cat /var/lib/fastploy/mesh/state.json"));
    return state.document.self.forward.map((entry) => `${entry.from} . ${entry.to}`);
}

const forwards = (forward, a, b) => forward.includes(`${meshAddressOf(a)}/32 . ${meshAddressOf(b)}/32`);

/** The pair a1–a2 at a step of its move off the hub, as the planner keeps it. */
function lanPair(step) {
    const base = {
        serverAId: "a1",
        serverBId: "a2",
        stepServerId: null,
        pathSince: new Date(),
        lanFailedUntil: null,
        lanFailures: 0,
        lanFailedAddresses: null,
        directFailedUntil: null,
        deadSince: null,
    };
    if (step === "LAN") return { ...base, path: "LAN", step: null, target: null, stepStartedAt: null };
    return { ...base, path: "HUB", step, target: "LAN", stepStartedAt: new Date() };
}

/** Every guest's document of a stage, applied at once from disk. */
async function apply(stage, pairs, view = {}) {
    const documents = meshDocuments(meshServers(view), pairs, new Date(), view.hub);
    await Promise.all(
        guests.map(async (guest) => {
            const { revision, payload } = documents.get(guest.name);
            await inGuest(
                guest.name,
                "umask 077; cat > /var/lib/fastploy/mesh/state.json && fastploy-agent boot mesh",
                {
                    input: JSON.stringify({ revision, document: payload }),
                },
            );
        }),
    );
    log(`applied stage ${stage}`);
    return documents;
}

/** `wg show wg0 dump`'s peers of a guest by public key: endpoint and latest handshake. */
async function peers(name) {
    const lines = (await inGuest(name, "wg show wg0 dump")).trim().split("\n").slice(1);
    return new Map(
        lines.map((line) => {
            const [publicKey, , endpoint, allowedIps, handshake] = line.split("\t");
            return [publicKey, { endpoint, allowedIps, handshake: Number(handshake) }];
        }),
    );
}

/**
 * Every pair handshakes on the planner's path; every Server reaches every other over wg0, at its mesh address and from
 * its container address to the other's, which only the container subnets in the documents route.
 */
async function checkPaths(documents) {
    const table = [];
    for (const guest of guests) table.push(...(await pathsOf(guest, documents.get(guest.name).payload)));
    for (const from of guests) {
        await Promise.all(guests.filter((to) => to !== from).map((to) => checkReach(from, to)));
    }
    log(`every guest reaches every other over wg0, mesh and container addresses; paths:\n  ${table.join("\n  ")}`);
}

/** The guest's peers on the planner's paths, once they handshook, each with its WireGuard endpoint if it has one. */
async function pathsOf(guest, payload) {
    const live = await waitForHandshakes(guest, payload);
    return payload.peers.map((peer) => {
        const wireGuard = live.get(peer.publicKey);
        return `${guest.name} → ${peer.server}: ${peer.path}${wireGuard ? `, handshake, endpoint ${wireGuard.endpoint}` : ""}`;
    });
}

/** `from` reaches `to` over wg0 at its mesh address, and from its container address to the other's. */
async function checkReach(from, to) {
    await inGuest(from.name, `ping -q -c 3 -W 2 ${meshAddressOf(to.name)}`).catch(() =>
        fail(`${from.name} does not reach ${to.name} over wg0`),
    );
    const [source, target] = [containerAddressOf(from.name), containerAddressOf(to.name)];
    await inGuest(from.name, `ping -q -c 3 -W 2 -I ${source} ${target}`).catch(() =>
        fail(`${from.name}'s container address does not reach ${to.name}'s over wg0`),
    );
}

/** Waits until each LAN or DIRECT peer of the document has a handshake, a WireGuard peer with an endpoint pinged. */
async function waitForHandshakes(guest, payload) {
    const wanted = payload.peers.filter((peer) => peer.path === "LAN" || peer.path === "DIRECT");
    for (let attempt = 0; attempt < 30; attempt++) {
        await Promise.all(
            wanted.map((peer) =>
                inGuest(guest.name, `ping -q -c 1 -W 1 ${meshAddressOf(peer.server)}`).catch(() => ""),
            ),
        );
        const live = await peers(guest.name);
        if (wanted.every((peer) => live.get(peer.publicKey)?.handshake > 0)) {
            const stray = payload.peers.filter((peer) => peer.path === "HUB" && live.has(peer.publicKey));
            if (stray.length > 0) fail(`${guest.name} has HUB peers as WireGuard peers: ${stray.map((p) => p.server)}`);
            return live;
        }
        await sleep(1000);
    }
    const live = await peers(guest.name);
    const missing = wanted.filter((peer) => !(live.get(peer.publicKey)?.handshake > 0)).map((peer) => peer.server);
    fail(`${guest.name} has no handshake with ${missing.join(", ")}`);
}

/** A full 1,280-byte packet crosses wg0 from behind the CGNAT; one byte more is refused locally, not fragmented. */
async function checkMtu() {
    const hub = meshAddressOf("hub");
    await inGuest("c1", `ping -q -c 3 -W 2 -M do -s 1252 ${hub}`);
    const tooBig = await inGuest("c1", `ping -c 1 -W 2 -M do -s 1253 ${hub} 2>&1; true`);
    if (!/message too long|mtu/i.test(tooBig)) fail(`c1 sent a 1,281-byte packet over wg0: ${tooBig}`);
    await inGuest("hub", "iperf3 -s -D -1");
    await sleep(1000);
    const iperf = JSON.parse(
        await inGuest("c1", `iperf3 -c ${hub} -t 5 --json`).catch(async (error) => {
            fail(`iperf3 from c1 to the hub: ${error.message}`);
        }),
    );
    log(
        `c1 (behind the CGNAT, underlay MTU 1,340) sends 1,280-byte packets unfragmented; iperf3 to the hub ` +
            `${(iperf.end.sum_received.bits_per_second / 1e6).toFixed(1)} Mbit/s, ${iperf.end.sum_sent.retransmits} retransmits`,
    );
}

/** Answers of a ping every 100 ms from `from` to `to` over wg0 while `during` runs, and the longest gap between them. */
async function pingThrough(from, to, seconds, during) {
    const pinging = inGuest(from, `ping -D -i 0.1 -w ${seconds} ${meshAddressOf(to)}`).catch((error) => error.message);
    await sleep(2000);
    await during();
    return pingGaps(await pinging);
}

const pairOf = (a, b, state) => ({
    serverAId: [a, b].sort()[0],
    serverBId: [a, b].sort()[1],
    target: null,
    step: null,
    stepStartedAt: null,
    stepServerId: null,
    pathSince: new Date(),
    lanFailedUntil: null,
    lanFailures: 0,
    lanFailedAddresses: null,
    directFailedUntil: null,
    deadSince: null,
    ...state,
});

/**
 * A HUB pair one of whose Servers turns PUBLIC (pub2, seen NAT until now) moves to DIRECT through the
 * probe, whose public side has a probe peer without an endpoint, without losing a running ping for over a second.
 */
async function checkHubToDirect() {
    const lan = lanPair("LAN");
    await apply("pub2 seen NAT", [lan], { nat: ["pub2"] });
    const result = await pingThrough("b1", "pub2", 40, () => moveToDirect(lan));
    const onB1 = (await peers("b1")).get(keyOf("pub2"));
    log(
        `HUB → DIRECT: ${result.replies} ping answers, longest gap ${result.gap.toFixed(3)} s; b1's peer ` +
            `pub2 at ${onB1?.endpoint}`,
    );
    if (result.gap > 1) fail(`HUB → DIRECT lost ${result.gap.toFixed(3)} s`);
    if (!onB1?.endpoint.startsWith(guestNamed("pub2").address)) fail("b1 is not DIRECT to pub2");
}

/** The pair b1–pub2 from HUB to DIRECT, as the planner steps it: the probe until both sides handshook, move, DIRECT. */
async function moveToDirect(lan) {
    const step = (name) =>
        pairOf("b1", "pub2", { path: "HUB", step: name, target: "DIRECT", stepStartedAt: new Date() });
    await apply("pub2 PUBLIC, probe", [lan, step("PROBE")]);
    await until(
        "the probe toward the public Server to handshake on both sides",
        async () =>
            handshookSince((await peers("pub2")).get(keyOf("b1"))) &&
            handshookSince((await peers("b1")).get(keyOf("pub2"))),
        { timeoutMs: 20_000, intervalMs: 500 },
    );
    await apply("pub2 PUBLIC, move", [lan, step("MOVE")]);
    await sleep(3000);
    await apply("pub2 PUBLIC, DIRECT", [lan, pairOf("b1", "pub2", { path: "DIRECT" })]);
}

/**
 * The hub stops being hub-capable; pub2 forwards every NAT pair first, then traffic moves to it. A ping
 * between two NAT Servers (b1 → s1) loses no more than a second.
 */
async function checkHubChange() {
    const lan = lanPair("LAN");
    const view = { notHub: ["hub"] };
    const result = await pingThrough("b1", "s1", 16, async () => {
        await apply("hub change pending", [lan], {
            ...view,
            hub: { id: "hub", nextId: "pub2", changeStartedAt: new Date() },
        });
        await sleep(3000);
        await apply("hub change done", [lan], { ...view, hub: { id: "pub2", nextId: null, changeStartedAt: null } });
    });
    const [forward, old] = [await forwardOf("pub2"), await forwardOf("hub")];
    log(`hub change: ${result.replies} ping answers b1 → s1, longest gap ${result.gap.toFixed(3)} s`);
    if (result.gap > 1) fail(`the hub change lost ${result.gap.toFixed(3)} s`);
    if (!forwards(forward, "b1", "s1")) fail("pub2 does not forward b1 and s1");
    if (forwards(old, "b1", "s1")) fail("the old hub still forwards b1 and s1");
    return await apply("final", [lan], { ...view, hub: { id: "pub2", nextId: null, changeStartedAt: null } });
}

const meshUnit = `[Unit]
Description=Fastploy mesh (wg0)
After=network-online.target
Wants=network-online.target
[Service]
Type=oneshot
RemainAfterExit=yes
ExecStart=/usr/local/bin/fastploy-agent boot mesh
[Install]
WantedBy=multi-user.target
`;

/**
 * A reboot of one side of a DIRECT pair, with no control plane: wg0 comes back from disk at boot
 * (fastploy-mesh.service, as the installer writes it) and the pair handshakes again. Measures how long that takes,
 * which a plan must not take for a dead path.
 */
async function checkReboot(name, peer) {
    await inGuest(
        name,
        "cat > /etc/systemd/system/fastploy-mesh.service && systemctl daemon-reload && systemctl enable fastploy-mesh.service",
        {
            input: meshUnit,
        },
    );
    const started = Date.now();
    await on(`incus restart ${guestName(name)}`);
    await until(`${peer} to reach ${name} again after its reboot`, () => reachedSince(peer, name, started), {
        timeoutMs: 240_000,
    });
    const seconds = (Date.now() - started) / 1000;
    const unit = await inGuest(name, "systemctl is-active fastploy-mesh.service; ip -br link show wg0");
    log(
        `reboot of ${name}: ${peer} reached it again over wg0 with a new handshake ${seconds.toFixed(1)} s after the ` +
            `restart began, wg0 from disk (${unit.trim().replaceAll("\n", "; ")})`,
    );
    if (seconds > 180)
        fail(`${name}'s DIRECT path took ${seconds.toFixed(1)} s to come back, past the 180 s a plan waits`);
}

/** Whether `from` reaches `to` with a ping over wg0 and handshook with it at or after `sinceMs`. */
async function reachedSince(from, to, sinceMs) {
    const answered = await inGuest(from, `ping -q -c 1 -W 1 ${meshAddressOf(to)}`).then(
        () => true,
        () => false,
    );
    return answered && handshookSince((await peers(from)).get(keyOf(to)), sinceMs);
}

/** a1 pings a2 every 100 ms and runs iperf3 to it while the pair moves off the hub; both may lose at most a second. */
async function checkMove() {
    const a2 = meshAddressOf("a2");
    await inGuest("a2", "iperf3 -s -D -1");
    await sleep(1000);
    const pinging = inGuest("a1", `ping -D -i 0.1 -w 24 ${a2}`).catch((error) => error.message);
    const iperf = inGuest("a1", `iperf3 -c ${a2} -t 22 -i 0.2 --json`);
    await sleep(3000);
    const documents = await moveOffHub();
    const ping = pingGaps(await pinging);
    const { intervals } = JSON.parse(await iperf);
    const stall = longestStall(intervals);
    const endpoint = (await peers("a1")).get(keyOf("a2"))?.endpoint;
    log(
        `the move: ${ping.replies} ping answers, longest gap ${ping.gap.toFixed(3)} s; iperf3 ` +
            `${intervals.length} intervals, longest without data ${stall.toFixed(1)} s; a1's peer a2 at ${endpoint}`,
    );
    if (ping.gap > 1) fail(`the ping lost ${ping.gap.toFixed(3)} s`);
    if (stall > 1) fail(`iperf3 carried nothing for ${stall.toFixed(1)} s`);
    await checkOnLan(endpoint);
    return documents;
}

/** The pair a1–a2 off the hub, as the planner steps it: the probe until a2 handshook with a1, move, LAN. */
async function moveOffHub() {
    await apply("probe", [lanPair("PROBE")]);
    await until(
        "a1 and a2 to handshake on their LAN",
        async () => handshookSince((await peers("a2")).get(keyOf("a1"))),
        {
            timeoutMs: 15_000,
            intervalMs: 500,
        },
    );
    await apply("move", [lanPair("MOVE")]);
    await sleep(3000);
    return await apply("lan", [lanPair("LAN")]);
}

/** a1 reaches a2 at its LAN address, `endpoint`, and the hub no longer forwards the pair. */
async function checkOnLan(endpoint) {
    if (endpoint !== `${guestNamed("a2").address}:51820`) fail(`a1 does not reach a2 on their LAN: ${endpoint}`);
    if (forwards(await forwardOf("hub"), "a1", "a2")) fail("the hub still forwards a1 and a2");
}

async function tearDown() {
    log("destroying the guests");
    await on(
        `cd ${remote} && ${node} guest.mjs destroy ${guests.map((guest) => guestName(guest.name)).join(" ")}`,
    ).catch((error) => log(`destroy: ${error.message}`));
    await on(`rm -rf ${remote}`);
    const left = await on(`incus list ${run} -c n -f csv`);
    if (left.trim()) fail(`guests left: ${left}`);
    log(`the test bed is as it was: no ${run} guest left`);
}

try {
    await setUp();
    const base = await apply("base", []);
    await Promise.all(guests.map(addContainer));
    await checkPaths(base);
    await checkMtu();
    await checkPaths(await checkMove());
    await checkHubToDirect();
    await checkPaths(await checkHubChange());
    await checkReboot("pub2", "b1");
    await checkReboot("b1", "pub2");
    log(
        "PASS: DR-4: every pair on the planner's path, CGNAT at 1,340 MTU, the move off the hub, HUB → DIRECT and a " +
            "hub change each within a second",
    );
} catch (error) {
    log(`FAIL: ${error.message}`);
    process.exitCode = 1;
} finally {
    // DR4_KEEP=1 keeps a failed run's guests for a look; destroy them with guest.mjs destroy afterwards.
    if (process.exitCode && process.env.DR4_KEEP) log(`kept the guests of ${run}`);
    else await tearDown();
}

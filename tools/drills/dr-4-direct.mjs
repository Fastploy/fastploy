#!/usr/bin/env node
// The mesh drill's internet half: DIRECT between two public Servers over the real internet.
//
//   node tools/drills/dr-4-direct.mjs [server-a, default test-bed-1] [server-b, default test-bed-2]
//
// Run it from a checkout with Go and Node 26; both Servers are reached with `tailscale ssh root@<name>` and must have no
// /var/lib/fastploy. It builds the Agent, gives each Server wg0's key and the mesh document the control plane's planner
// writes for two PUBLIC Servers at their public addresses, and runs `fastploy-agent boot mesh`, as fastploy-mesh.service
// does at boot with the control plane unreachable. It passes when each handshakes with the other at the other's public
// address and pings it over wg0. Then it deletes wg0, the Agent and its files, so both Servers are as they were.
import { execFile } from "node:child_process";
import { generateKeyPairSync } from "node:crypto";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { meshDocuments } from "../../src/server/compute/mesh-planner.service.ts";
import { run as runCommand } from "./host.mjs";

const names = [process.argv[2] ?? "test-bed-1", process.argv[3] ?? "test-bed-2"];
const here = path.dirname(new URL(import.meta.url).pathname);
const binary = "/root/fastploy-agent-dr4";
const log = (message) => console.log(`[${new Date().toISOString().slice(11, 19)}Z] ${message}`);

/** A command as root on a test-bed Server, through Tailscale SSH. */
const on = (server, command, input) => runCommand("tailscale", ["ssh", `root@${server}`, command], { input });

function wireGuardKeys() {
    const { privateKey, publicKey } = generateKeyPairSync("x25519");
    const raw = (key, field) => Buffer.from(key.export({ format: "jwk" })[field], "base64url").toString("base64");
    return { private: raw(privateKey, "d"), public: raw(publicKey, "x") };
}

const servers = names.map((name, index) => ({ name, index }));

/** The Server is bare, with no Fastploy files or wg0; it gets its address and a WireGuard key pair. */
async function prepare(server) {
    const leftovers = await on(
        server.name,
        "ls -d /var/lib/fastploy /etc/fastploy 2>/dev/null; ip link show wg0 2>/dev/null; true",
    );
    if (leftovers.trim()) {
        throw new Error(`${server.name} is not bare: it has /var/lib/fastploy, /etc/fastploy or wg0`);
    }
    server.address = (await on(server.name, "ip -4 -o route get 1.1.1.1 | sed 's/.* src \\([0-9.]*\\).*/\\1/'")).trim();
    server.keys = wireGuardKeys();
}

/** The Agent built for linux/amd64. */
async function buildAgent() {
    log("building fastploy-agent for linux/amd64");
    const build = await mkdtemp(path.join(os.tmpdir(), "dr-4-direct-"));
    await promisify(execFile)("go", ["build", "-o", path.join(build, "agent"), "./cmd/fastploy-agent"], {
        cwd: path.join(here, "../../agent"),
        env: { ...process.env, CGO_ENABLED: "0", GOOS: "linux", GOARCH: "amd64" },
    });
    const agent = await readFile(path.join(build, "agent"));
    await rm(build, { recursive: true });
    return agent;
}

/** The Server's Agent, wg0's key and its mesh document, applied as fastploy-mesh.service does at boot. */
async function bootMesh(server, agent, { revision, payload }) {
    await on(server.name, `cat > ${binary} && chmod 755 ${binary}`, agent);
    await on(
        server.name,
        "umask 077; mkdir -p /var/lib/fastploy/mesh && cat > /var/lib/fastploy/mesh/wg.key",
        `${server.keys.private}\n`,
    );
    await on(
        server.name,
        "umask 077; cat > /var/lib/fastploy/mesh/state.json",
        JSON.stringify({ revision, document: payload }),
    );
    await on(server.name, `${binary} boot mesh`);
    log(
        `${server.name}: wg0 up as ${payload.self.address}, its peer ${payload.peers[0].server} ${payload.peers[0].path} at ${payload.peers[0].endpoint}`,
    );
}

/** `server` pings `other` over wg0 without losing a packet. */
async function checkReach(server, other) {
    const answer = await on(server.name, `ping -c 5 -i 0.2 -W 2 10.192.98.${other.index + 1} | tail -2`);
    const dump = await on(server.name, "cat /sys/class/net/wg0/mtu; ip -o -4 address show dev wg0");
    log(
        `${server.name} → ${other.name} over wg0: ${answer.trim().replaceAll("\n", "; ")}; ${dump.trim().replaceAll("\n", "; ")}`,
    );
    if (!/ 0% packet loss/.test(answer)) throw new Error(`${server.name} does not reach ${other.name} over wg0`);
}

async function run() {
    for (const server of servers) await prepare(server);
    const agent = await buildAgent();
    const documents = meshDocuments(
        servers.map((server) => ({
            id: server.name,
            name: server.name,
            meshAddress: `10.192.98.${server.index + 1}/24`,
            publicKey: server.keys.public,
            reachability: "PUBLIC",
            publicEndpoint: `${server.address}:51820`,
            lan: [],
            containerSubnet: null,
            hubCapable: true,
        })),
        [],
        new Date(),
    );
    await Promise.all(servers.map((server) => bootMesh(server, agent, documents.get(server.name))));
    for (const [server, other] of [servers, [...servers].reverse()]) await checkReach(server, other);
}

async function clean() {
    for (const server of servers) {
        await on(server.name, `ip link delete wg0 2>/dev/null; rm -rf /var/lib/fastploy ${binary}; true`);
        const left = (
            await on(server.name, "ls -d /var/lib/fastploy 2>/dev/null; ip link show wg0 2>/dev/null; true")
        ).trim();
        log(left ? `${server.name} still has ${left}` : `${server.name} is back to bare: no wg0, no /var/lib/fastploy`);
    }
}

try {
    await run();
    log("PASS: DR-4 T4: DIRECT between two public Servers over the internet");
} catch (error) {
    log(`FAIL: ${error.message}`);
    process.exitCode = 1;
} finally {
    await clean();
}

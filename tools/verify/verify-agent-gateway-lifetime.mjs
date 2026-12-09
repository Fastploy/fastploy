import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { connect, createServer } from "node:net";
import { fileURLToPath } from "node:url";

const binary = fileURLToPath(new URL("../../.fastploy/agent/bin/fastploy-agent-gateway", import.meta.url));

function start(publicAddress, internalAddress) {
    const child = spawn(binary, [], {
        env: {
            ...process.env,
            FP_AGENT_GATEWAY_KEY: randomBytes(32).toString("hex"),
            FP_AGENT_GATEWAY_PARENT_PIPE: "true",
            FP_GATEWAY_LISTEN_ADDRESS: publicAddress,
            FP_GATEWAY_INTERNAL_LISTEN_ADDRESS: internalAddress,
        },
        stdio: ["pipe", "ignore", "pipe"],
    });
    const exit = once(child, "exit");
    const timeout = setTimeout(() => child.kill("SIGKILL"), 15_000);
    void exit.finally(() => clearTimeout(timeout)).catch(() => undefined);
    return { child, exit };
}

async function unusedPorts(count) {
    const servers = Array.from({ length: count }, () => createServer());
    try {
        for (const server of servers) {
            server.listen(0, "127.0.0.1");
            await once(server, "listening");
        }
        return servers.map((server) => {
            const address = server.address();
            if (!address || typeof address === "string") throw new Error("Expected TCP listener");
            return address.port;
        });
    } finally {
        await Promise.all(servers.map(closeServer));
    }
}

async function waitForListener(port, exit) {
    for (let attempt = 0; attempt < 200; attempt++) {
        const connected = await new Promise((resolve) => {
            const socket = connect({ host: "127.0.0.1", port });
            socket.once("connect", () => {
                socket.destroy();
                resolve(true);
            });
            socket.once("error", () => resolve(false));
            socket.setTimeout(100, () => {
                socket.destroy();
                resolve(false);
            });
        });
        if (connected) return;
        const state = await Promise.race([
            exit.then((value) => ({ exited: value })),
            new Promise((resolve) => setTimeout(() => resolve(undefined), 25)),
        ]);
        if (state) throw new Error(`Gateway exited before port ${port} was reachable: ${state.exited}`);
    }
    throw new Error(`Gateway port ${port} did not become reachable.`);
}

async function assertPortReleased(port) {
    const server = createServer();
    server.listen(port, "127.0.0.1");
    try {
        await once(server, "listening");
    } finally {
        await closeServer(server);
    }
}

async function closeServer(server) {
    if (!server.listening) return;
    server.close();
    await once(server, "close");
}

async function forceStop(child, exit) {
    if (child.exitCode !== null || child.signalCode !== null) return;
    child.kill("SIGKILL");
    await exit.catch(() => undefined);
}

const [publicPort, internalPort] = await unusedPorts(2);
const managed = start(`127.0.0.1:${publicPort}`, `127.0.0.1:${internalPort}`);
managed.child.stderr.resume();
try {
    await Promise.all([waitForListener(publicPort, managed.exit), waitForListener(internalPort, managed.exit)]);
    managed.child.stdin.end();
    assert.deepEqual(await managed.exit, [0, null]);
    await assertPortReleased(publicPort);
    await assertPortReleased(internalPort);
    console.log("PASS live gateway exits on parent EOF and releases both listener ports");
} finally {
    await forceStop(managed.child, managed.exit);
}

const occupied = createServer();
occupied.listen(0, "127.0.0.1");
await once(occupied, "listening");
let blocked;
try {
    const address = occupied.address();
    if (!address || typeof address === "string") throw new Error("Expected TCP listener");
    blocked = start(`127.0.0.1:${address.port}`, "127.0.0.1:0");
    blocked.child.stderr.resume();
    assert.deepEqual(await blocked.exit, [1, null]);
    console.log("PASS gateway reports bind failures with nonzero exit status");
} finally {
    if (blocked) await forceStop(blocked.child, blocked.exit);
    await closeServer(occupied);
}

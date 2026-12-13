import { createHash } from "node:crypto";
import { once } from "node:events";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { Agent, getGlobalDispatcher, setGlobalDispatcher } from "undici";
import { type WebSocket, WebSocketServer } from "ws";

const db = vi.hoisted(() => ({ replica: vi.fn(), replicas: vi.fn(), removed: vi.fn(), session: vi.fn() }));
vi.mock("../adapters/db.client", () => ({
    default: {
        client: {
            replica: { findUnique: db.replica, findMany: db.replicas },
            removedReplica: { findFirst: db.removed },
            agentSession: { findFirst: db.session },
        },
    },
}));

import { protocolV1Fixture } from "@/__tests__/agent-protocol.utils";
import { ApiNotFoundException } from "@/shared/model/service.exception.model";
import runtimeClient, { formatLogEntry } from "./runtime-client";

const KEY = "gateway-key-for-the-runtime-client-spec-0001";
const target = { replicaId: "r-web1", appId: "app-1", environmentId: "env-1", serverId: "server-1" };

async function fakeGateway(answer: (request: IncomingMessage, response: ServerResponse) => void) {
    const requests: string[] = [];
    const sockets = new WebSocketServer({ noServer: true });
    const server = createServer((request, response) => {
        requests.push(request.url ?? "");
        if (request.headers.authorization !== `Bearer ${KEY}`) {
            response.writeHead(401).end();
            return;
        }
        answer(request, response);
    });
    const upgrades: { url: string; socket: WebSocket; messages: { data: Buffer; binary: boolean }[] }[] = [];
    server.on("upgrade", (request, socket, head) => {
        if (request.headers.authorization !== `Bearer ${KEY}`) {
            socket.end("HTTP/1.1 401 Unauthorized\r\n\r\n");
            return;
        }
        if (request.url?.includes("/r-gone/")) {
            socket.end("HTTP/1.1 404 Not Found\r\n\r\n");
            return;
        }
        sockets.handleUpgrade(request, socket, head, (ws) => {
            const messages: { data: Buffer; binary: boolean }[] = [];
            ws.on("message", (data: Buffer, binary: boolean) => messages.push({ data, binary }));
            upgrades.push({ url: request.url ?? "", socket: ws, messages });
        });
    });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const { port } = server.address() as AddressInfo;
    db.session.mockResolvedValue({ gatewayUrl: `http://127.0.0.1:${port}` });
    return {
        requests,
        upgraded: async () => {
            await vi.waitFor(() => expect(upgrades.length).toBeGreaterThan(0));
            return upgrades[upgrades.length - 1] as (typeof upgrades)[number];
        },
        upgradeCount: () => upgrades.length,
        close: () => {
            sockets.close();
            server.closeAllConnections();
            server.close();
        },
    };
}

describe("runtime client", () => {
    let gateway: Awaited<ReturnType<typeof fakeGateway>> | undefined;
    beforeEach(() => {
        vi.clearAllMocks();
        vi.stubEnv("FP_AGENT_GATEWAY_KEY", KEY);
    });
    afterEach(() => {
        gateway?.close();
        gateway = undefined;
        vi.unstubAllEnvs();
    });

    it("resolves a Replica's Server and Environment from its row, and refuses another App's", async () => {
        db.replica.mockResolvedValue({ id: "r-web1", appId: "app-1", environmentId: "env-1", serverId: "server-1" });
        await expect(runtimeClient.target("r-web1")).resolves.toEqual(target);
        await expect(runtimeClient.target("r-web1", "app-2")).rejects.toBeInstanceOf(ApiNotFoundException);
        db.replica.mockResolvedValue(null);
        db.removed.mockResolvedValue({ id: "r-web1", appId: "app-1", environmentId: "env-1", serverId: "server-1" });
        await expect(runtimeClient.target("r-web1")).resolves.toEqual(target);
        db.removed.mockResolvedValue(null);
        await expect(runtimeClient.target("r-none")).rejects.toBeInstanceOf(ApiNotFoundException);
    });

    it("reads a container's log through the gateway, with the Environment the Agent checks", async () => {
        gateway = await fakeGateway((_request, response) => {
            response.writeHead(200, { "content-type": "application/x-ndjson" });
            response.end(
                '{"time":"2026-12-06T08:00:00Z","stream":"stdout","log":"one"}\n' +
                    '{"time":"2026-12-06T08:00:01Z","stream":"stderr","log":"two ☃"}\n',
            );
        });
        const text = await runtimeClient.logText(target, { tail: 10, since: "2026-12-06T07:00:00Z", previous: true });
        expect(text).toBe("2026-12-06T08:00:00Z one\n2026-12-06T08:00:01Z two ☃\n");
        expect(gateway.requests).toEqual([
            "/server/server-1/agent/v1/runtime/containers/r-web1/logs?environment=env-1&tail=10&since=2026-12-06T07%3A00%3A00Z&previous=true",
        ]);
        expect(formatLogEntry({ time: "t", stream: "stdout", log: "x" })).toBe("t x\n");
    });

    it("keeps following the log of an App that prints nothing for longer than an answer may stay silent", async () => {
        const usual = getGlobalDispatcher();
        const impatient = new Agent({ bodyTimeout: 100 });
        setGlobalDispatcher(impatient);
        onTestFinished(async () => {
            setGlobalDispatcher(usual);
            await impatient.destroy();
        });
        gateway = await fakeGateway((_request, response) => {
            response.writeHead(200, { "content-type": "application/x-ndjson" });
            response.write('{"time":"2026-12-06T08:00:00Z","stream":"stdout","log":"ready"}\n');
            setTimeout(() => response.end('{"time":"2026-12-06T08:20:00Z","stream":"stdout","log":"GET /"}\n'), 2_500);
        });
        const printed: string[] = [];
        for await (const { log } of runtimeClient.logs(target, { follow: true })) printed.push(log);
        expect(printed).toEqual(["ready", "GET /"]);
    });

    it.each([
        [404, "", "The Server does not hold this Replica."],
        [403, "The Replica is not in the Environment the request names.", "The Replica is not in the Environment"],
        [429, "busy", "busy"],
        [502, "upstream", "cannot be reached right now"],
    ])("says why the Agent refused a stream (%i)", async (status, body, message) => {
        gateway = await fakeGateway((_request, response) => response.writeHead(status).end(body));
        await expect(runtimeClient.logText(target)).rejects.toThrow(message);
    });

    it("reads a Server's statistics and its proxy's through the gateway, as the protocol shapes them", async () => {
        const answers: Record<string, unknown> = {
            "/server/server-1/agent/v1/runtime/stats": protocolV1Fixture("runtime.stats.json"),
            "/server/server-1/agent/v1/proxy/stats": protocolV1Fixture("proxy.stats.json"),
        };
        gateway = await fakeGateway((request, response) => {
            const answer = answers[request.url ?? ""];
            response.writeHead(answer ? 200 : 404).end(JSON.stringify(answer ?? {}));
        });
        await expect(runtimeClient.serverStats("server-1")).resolves.toMatchObject({
            server: { cpuUsageMicros: 60550000 },
        });
        await expect(runtimeClient.proxyStats("server-1")).resolves.toMatchObject({
            startedAt: "2026-12-04T08:00:00Z",
        });
        answers["/server/server-1/agent/v1/runtime/stats"] = { at: "not a time" };
        await expect(runtimeClient.serverStats("server-1")).rejects.toThrow();
        db.session.mockResolvedValue(null);
        await expect(runtimeClient.proxyStats("server-1")).rejects.toThrow(
            "The Server is not connected to Fastploy right now.",
        );
    });

    it("refuses before any request when the Server has no open session or the gateway key is missing", async () => {
        db.session.mockResolvedValue(null);
        await expect(runtimeClient.logText(target)).rejects.toThrow("is not connected to Fastploy right now");
        db.session.mockResolvedValue({ gatewayUrl: "https://gateway.example.com" });
        await expect(runtimeClient.logText(target)).rejects.toThrow("is not connected to Fastploy right now");
        db.session.mockResolvedValue({ gatewayUrl: "http://127.0.0.1:1" });
        vi.stubEnv("FP_AGENT_GATEWAY_KEY", "");
        await expect(runtimeClient.logText(target)).rejects.toThrow("FP_AGENT_GATEWAY_KEY");
    });

    it("runs a process with the exec stream's frames: the request, stdin, a resize, stdin's end, and the exit", async () => {
        gateway = await fakeGateway(() => undefined);
        const opening = runtimeClient.exec(target, {
            command: ["/bin/sh"],
            tty: true,
            stdin: true,
            columns: 80,
            rows: 24,
        });
        const { url, socket, messages } = await gateway.upgraded();
        const exec = await opening;
        await vi.waitFor(() => expect(messages).toHaveLength(1));
        const [request] = messages;
        expect(url).toBe("/server/server-1/agent/v1/runtime/containers/r-web1/exec");
        expect(request?.binary).toBe(false);
        expect(JSON.parse(String(request?.data))).toEqual({
            environment: "env-1",
            command: ["/bin/sh"],
            tty: true,
            stdin: true,
            columns: 80,
            rows: 24,
            timeoutSeconds: null,
        });
        const output: string[] = [];
        exec.onOutput((data, stream) => output.push(`${stream}:${data.toString()}`));
        expect(exec.unsentBytes()).toBe(0);
        exec.write("ls\n");
        exec.resize(100, 30);
        exec.closeStdin();
        await vi.waitFor(() => expect(messages).toHaveLength(4));
        expect(messages.slice(1).map(({ data }) => [data[0], String(data.subarray(1))])).toEqual([
            [0, "ls\n"],
            [4, '{"columns":100,"rows":30}'],
            [5, ""],
        ]);
        socket.send(Buffer.concat([Buffer.from([1]), Buffer.from("file\n")]));
        socket.send(Buffer.concat([Buffer.from([2]), Buffer.from("warn\n")]));
        socket.send(
            Buffer.concat([
                Buffer.from([3]),
                Buffer.from('{"code":137,"signal":"SIGKILL","oomKilled":true,"error":null}'),
            ]),
        );
        socket.close();
        await expect(exec.exited).resolves.toEqual({ code: 137, signal: "SIGKILL", oomKilled: true, error: null });
        expect(output).toEqual(["stdout:file\n", "stderr:warn\n"]);
    });

    it("says how an exec stream ended without its exit, and why the Agent refused one", async () => {
        gateway = await fakeGateway(() => undefined);
        const opening = runtimeClient.exec(target, { command: ["true"] });
        const { socket } = await gateway.upgraded();
        const exec = await opening;
        socket.terminate();
        await expect(exec.exited).resolves.toMatchObject({ code: -1, error: expect.stringContaining("ended") });
        await expect(runtimeClient.exec({ ...target, replicaId: "r-gone" }, { command: ["true"] })).rejects.toThrow(
            "The Server does not hold this Replica.",
        );
    });

    it("runs a command to its end, with all of stdout, a capped stderr and the Agent's timeout", async () => {
        gateway = await fakeGateway(() => undefined);
        const running = runtimeClient.runInContainer(target, ["psql", "-c", "SELECT 1"], 60);
        const { socket, messages } = await gateway.upgraded();
        await vi.waitFor(() => expect(messages).toHaveLength(1));
        expect(JSON.parse(String(messages[0].data))).toMatchObject({
            command: ["psql", "-c", "SELECT 1"],
            tty: false,
            stdin: false,
            timeoutSeconds: 60,
        });
        socket.send(Buffer.concat([Buffer.from([1]), Buffer.from("1\n")]));
        socket.send(Buffer.concat([Buffer.from([2]), Buffer.alloc(10_000, "e")]));
        socket.send(Buffer.concat([Buffer.from([2]), Buffer.from("more")]));
        socket.send(
            Buffer.concat([Buffer.from([3]), Buffer.from('{"code":1,"signal":null,"oomKilled":false,"error":null}')]),
        );
        socket.close();
        const result = await running;
        expect(result).toMatchObject({ stdout: "1\n", failed: true, exit: { code: 1 } });
        expect(result.stderr).toBe("e".repeat(8_192));
    });

    const frame = (channel: number, data: string | Buffer) =>
        Buffer.concat([Buffer.from([channel]), Buffer.from(data as string)]);

    it.each([
        ["is not JSON", "not json"],
        ["is another shape", '{"code":"0"}'],
    ])("ends only the command whose exit %s", async (_case, exit) => {
        gateway = await fakeGateway(() => undefined);
        const running = runtimeClient.runInContainer(target, ["true"]);
        const { socket } = await gateway.upgraded();
        socket.send(frame(3, exit));
        socket.close();
        await expect(running).resolves.toMatchObject({ failed: true, exit: { code: -1, error: expect.any(String) } });
    });

    it("ends only the stream that sends a frame past the limit", async () => {
        gateway = await fakeGateway(() => undefined);
        const running = runtimeClient.runInContainer(target, ["true"]);
        const { socket } = await gateway.upgraded();
        socket.on("error", () => undefined);
        socket.send(frame(1, Buffer.alloc(2 * 1024 * 1024)));
        await expect(running).resolves.toMatchObject({ stdout: "", failed: true, exit: { code: -1 } });
        const forwarding = runtimeClient.forward(target, 5432);
        await vi.waitFor(() => expect(gateway?.upgradeCount()).toBe(2));
        const forwarded = await forwarding;
        (await gateway.upgraded()).socket.send(Buffer.alloc(2 * 1024 * 1024));
        const ended = new Promise((resolve) => forwarded.once("close", resolve));
        forwarded.resume();
        await ended;
    });

    it("keeps at most 8 MiB of what a command prints, and then ends it", async () => {
        gateway = await fakeGateway(() => undefined);
        const running = runtimeClient.runInContainer(target, ["yes"]);
        const { socket } = await gateway.upgraded();
        const ended = once(socket, "close");
        for (let sent = 0; sent < 9; sent++) socket.send(frame(1, Buffer.alloc(1024 * 1024 - 1, "y")));
        const { stdout, failed, exit } = await running;
        await ended;
        expect(stdout.length).toBeLessThanOrEqual(8 * 1024 * 1024);
        expect(failed).toBe(true);
        expect(exit.error).toBe("The command printed more than Fastploy reads.");
    });

    it("keeps a character whole that the Server splits across two frames", async () => {
        gateway = await fakeGateway(() => undefined);
        const running = runtimeClient.runInContainer(target, ["echo"]);
        const { socket } = await gateway.upgraded();
        const bytes = Buffer.from("é");
        socket.send(frame(1, bytes.subarray(0, 1)));
        socket.send(frame(1, bytes.subarray(1)));
        socket.send(frame(3, '{"code":0,"signal":null,"oomKilled":false,"error":null}'));
        socket.close();
        await expect(running).resolves.toMatchObject({ stdout: "é", failed: false });
    });

    it("skips a log line it cannot read, and stops at one without an end", async () => {
        const line = '{"time":"2026-12-06T08:00:00Z","stream":"stdout","log":"one"}\n';
        gateway = await fakeGateway((_request, response) => response.end(`not json\n{"time":1}\n\n${line}`));
        await expect(runtimeClient.logText(target)).resolves.toBe("2026-12-06T08:00:00Z one\n");
        gateway.close();

        const stopped = Promise.withResolvers<void>();
        gateway = await fakeGateway((_request, response) => {
            response.on("close", stopped.resolve);
            const more = () => {
                while (!response.destroyed && response.write(Buffer.alloc(64 * 1024, "x")));
            };
            response.on("drain", more);
            more();
        });
        await expect(runtimeClient.logText(target)).rejects.toThrow("a log larger than Fastploy reads");
        await stopped.promise;
    });

    it("reads no more of an answer or a refusal than one holds", async () => {
        gateway = await fakeGateway((request, response) => {
            response.writeHead(request.url?.endsWith("/proxy/stats") ? 403 : 200);
            response.end(Buffer.alloc(17 * 1024 * 1024, " "));
        });
        await expect(runtimeClient.serverStats("server-1")).rejects.toThrow("a larger answer than Fastploy reads");
        await expect(runtimeClient.proxyStats("server-1")).rejects.toThrow("The Server refused the stream (403).");
    });

    it("stops reading a paused command's output, and still ends it", async () => {
        gateway = await fakeGateway(() => undefined);
        const opening = runtimeClient.exec(target, { command: ["sh"] });
        const { socket } = await gateway.upgraded();
        const exec = await opening;
        const output: string[] = [];
        exec.onOutput((data) => output.push(String(data)));
        exec.pause();
        await new Promise<void>((resolve) => socket.send(frame(1, "later"), () => resolve()));
        expect(output).toEqual([]);
        exec.resume();
        await vi.waitFor(() => expect(output).toEqual(["later"]));
        exec.pause();
        exec.close();
        await expect(exec.exited).resolves.toMatchObject({ code: -1 });
    });

    it("opens a forward to a port and an archive of a path, naming the Environment", async () => {
        gateway = await fakeGateway((_request, response) => {
            response.writeHead(200, { "content-type": "application/gzip" });
            response.end(Buffer.from([0x1f, 0x8b]));
        });
        const forwarded = runtimeClient.forward(target, 5432);
        const { url } = await gateway.upgraded();
        (await forwarded).close();
        expect(url).toBe("/server/server-1/agent/v1/runtime/containers/r-web1/forward?environment=env-1&port=5432");

        const archive = await runtimeClient.archive(target, "/data");
        const bytes = new Uint8Array(await new Response(archive).arrayBuffer());
        expect([...bytes]).toEqual([0x1f, 0x8b]);
        expect(gateway.requests.at(-1)).toBe(
            "/server/server-1/agent/v1/runtime/containers/r-web1/archive?environment=env-1&path=%2Fdata",
        );
    });

    it("reads a copy of a Volume kept in returned/ with the SHA-256 of its image", async () => {
        gateway = await fakeGateway((_request, response) => {
            response.writeHead(200, { "content-type": "application/gzip", "x-fastploy-image-sha256": "c".repeat(64) });
            response.end(Buffer.from([0x1f, 0x8b]));
        });

        const { body, sha256 } = await runtimeClient.returnedImage({ volumeHandle: "vol-1", serverId: "server-1" });

        expect([...new Uint8Array(await new Response(body).arrayBuffer())]).toEqual([0x1f, 0x8b]);
        expect(sha256).toBe("c".repeat(64));
        expect(gateway.requests.at(-1)).toBe("/server/server-1/agent/v1/runtime/volumes/vol-1/returned");
    });

    it("hands a forward's first bytes to the caller though they arrive with the handshake, as MySQL's greeting can", async () => {
        // Sent in the same write as the upgrade, so the bytes arrive before the WebSocket's open event has been
        // answered.
        const server = createServer();
        server.on("upgrade", (request, socket) => {
            const accept = createHash("sha1")
                .update(`${request.headers["sec-websocket-key"]}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`)
                .digest("base64");
            const greeting = Buffer.from("greeting");
            socket.write(
                Buffer.concat([
                    Buffer.from(
                        `HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`,
                    ),
                    Buffer.from([0x82, greeting.length]),
                    greeting,
                ]),
            );
        });
        server.listen(0, "127.0.0.1");
        await once(server, "listening");
        db.session.mockResolvedValue({ gatewayUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}` });
        const received: string[] = [];

        const socket = await runtimeClient.forward(target, 3306);
        socket.on("message", (data) => received.push(String(data)));
        socket.resume();

        await vi.waitFor(() => expect(received).toEqual(["greeting"]));
        socket.terminate();
        server.closeAllConnections();
        server.close();
    });

    it("lists an App's live Replicas, oldest first", async () => {
        db.replicas.mockResolvedValue([
            {
                id: "r-a",
                appId: "app-1",
                environmentId: "env-1",
                serverId: "s",
                phase: "RUNNING",
                ready: true,
                restarts: 0,
                server: { name: "server-a", lostAt: null, agentSessions: [{ id: "session-1" }], eventCursor: null },
            },
        ]);
        await expect(runtimeClient.liveReplicas("app-1")).resolves.toEqual([
            expect.objectContaining({ id: "r-a", replicaId: "r-a", serverName: "server-a", serverReach: "CONNECTED" }),
        ]);
        expect(db.replicas).toHaveBeenCalledWith(
            expect.objectContaining({
                where: {
                    appId: "app-1",
                    role: "APP",
                    desiredState: { not: "STOP" },
                    phase: { notIn: ["LOST", "STOPPED"] },
                },
            }),
        );
    });
});

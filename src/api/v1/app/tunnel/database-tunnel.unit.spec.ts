import { EventEmitter, once } from "node:events";
import { createServer, request } from "node:http";
import net, { type AddressInfo } from "node:net";
import { WebSocket, WebSocketServer } from "ws";
import { ForbiddenException, ServiceException } from "@/shared/model/service.exception.model";
import { required } from "@/shared/utils/required.utils";

const mocks = vi.hoisted(() => ({
    identity: vi.fn(),
    database: vi.fn(),
    replicas: vi.fn(),
    forward: vi.fn(),
}));
vi.mock("@/server/utils/requester-identity.utils", () => ({ getIdentityFromApiKeyHeader: mocks.identity }));
vi.mock("./tunnel.routes", () => ({ tunnelDatabase: mocks.database }));
vi.mock("@/server/runtime/runtime-client", () => ({
    default: { liveReplicas: mocks.replicas, forward: mocks.forward },
}));

import { guardUpgrades } from "@/api/host/upgrades";
import databaseTunnel from "./database-tunnel";

const identity = { type: "apiKey", session: { organizationId: "org-1" } };
const app = { id: "app-db", name: "db", environmentId: "env-1", environment: { computeId: "compute-1" } };
const replica = (id: string, phase: string, ready: boolean) => ({
    id,
    replicaId: id,
    appId: "app-db",
    environmentId: "env-1",
    serverId: "server-1",
    phase,
    ready,
    restarts: 0,
});

/** As the runtime client hands a forward on. */
async function openedPaused(port: number) {
    const socket = new WebSocket(`ws://127.0.0.1:${port}`);
    socket.once("open", () => socket.pause());
    await once(socket, "open");
    return socket;
}

/**
 * A WebSocket server on the loopback that echoes upper-cased, which the mocked runtime client connects to as through
 * the gateway.
 */
async function echoingDatabase(greeting?: string) {
    const agent = new WebSocketServer({ port: 0, host: "127.0.0.1" });
    await once(agent, "listening");
    const ended = new EventEmitter();
    let agentSide: WebSocket | undefined;
    let upstream: WebSocket | undefined;
    agent.on("connection", (socket) => {
        agentSide = socket;
        if (greeting) socket.send(Buffer.from(greeting));
        socket.on("message", (data) => socket.send(Buffer.from(String(data).toUpperCase())));
        socket.on("close", () => ended.emit("ended"));
    });
    const { port } = agent.address() as AddressInfo;
    mocks.forward.mockImplementation(async () => {
        upstream = await openedPaused(port);
        return upstream;
    });
    return {
        ended,
        closeFromDatabase: () => agentSide?.close(),
        stop: () => agent.close(),
        agentSide: () => required(agentSide),
        upstream: () => required(upstream),
    };
}

async function tunnelServer() {
    const server = createServer((_request, response) => response.end("ok"));
    guardUpgrades(server, { dev: false });
    databaseTunnel.attach(server);
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const { port } = server.address() as AddressInfo;
    const open = (path = "/api/database-tunnel/app-db", headers: Record<string, string> = {}) =>
        new WebSocket(`ws://127.0.0.1:${port}${path}`, { headers: { authorization: "Bearer fp_key", ...headers } });
    return { open, port, close: () => server.close() };
}

/** The status answered to a request for another protocol at `path`, sent as it is. */
async function upgradeStatus(port: number, path: string) {
    const asked = request({ port, host: "127.0.0.1", path, headers: { connection: "Upgrade", upgrade: "websocket" } });
    asked.end();
    const [response] = await once(asked, "response");
    response.resume();
    return response.statusCode;
}

async function echoes(open: () => WebSocket) {
    const socket = open();
    await once(socket, "open");
    socket.send(Buffer.from("select 1"));
    const [answer] = await once(socket, "message");
    expect(String(answer)).toBe("SELECT 1");
    socket.close();
}

const closed = async (socket: WebSocket) => {
    const [code, reason] = await once(socket, "close");
    return { code, reason: String(reason) };
};

let server: Awaited<ReturnType<typeof tunnelServer>>;

beforeEach(async () => {
    vi.clearAllMocks();
    mocks.identity.mockResolvedValue(identity);
    mocks.database.mockResolvedValue({ app, database: { port: 5432 } });
    mocks.replicas.mockResolvedValue([replica("db-old", "PULLING", false), replica("db-1", "RUNNING", true)]);
    server = await tunnelServer();
});

afterEach(() => server.close());

it("forwards to the database's running Replica through the Agent and carries bytes both ways", async () => {
    const database = await echoingDatabase();
    const socket = server.open();
    await once(socket, "open");
    socket.send(Buffer.from("select 1"));
    const [answer] = await once(socket, "message");
    expect(String(answer)).toBe("SELECT 1");
    expect(mocks.identity).toHaveBeenCalledWith("Bearer fp_key", undefined);
    expect(mocks.database).toHaveBeenCalledWith(identity, "app-db");
    expect(mocks.replicas).toHaveBeenCalledWith("app-db");
    expect(mocks.forward).toHaveBeenCalledWith(expect.objectContaining({ replicaId: "db-1" }), 5432);

    socket.close();
    await once(database.ended, "ended");
    database.stop();
});

it("carries what a database says first, before the client sends anything, as MySQL's greeting", async () => {
    const database = await echoingDatabase("greeting");
    const socket = server.open();
    const [answer] = await once(socket, "message");
    expect(String(answer)).toBe("greeting");

    socket.close();
    await once(database.ended, "ended");
    database.stop();
});

it("closes the client's WebSocket when the database's side ends", async () => {
    const database = await echoingDatabase();
    const socket = server.open();
    await once(socket, "open");
    socket.send(Buffer.from("ping"));
    await once(socket, "message");
    database.closeFromDatabase();
    await expect(closed(socket)).resolves.toMatchObject({ code: 1000 });
    database.stop();
});

it.each([
    ["no key", () => mocks.identity.mockResolvedValue(null), 4401],
    [
        "a key that may not deploy",
        () => mocks.database.mockRejectedValue(new ForbiddenException("This API key can only read.")),
        4403,
        "This API key can only read.",
    ],
    [
        "an App",
        () => mocks.database.mockRejectedValue(new ServiceException("web is not a database.")),
        4400,
        "web is not a database.",
    ],
    [
        "a stopped database",
        () => mocks.replicas.mockResolvedValue([]),
        4400,
        "db is not running. Start it, then connect again.",
    ],
])("refuses %s with 4000 plus the REST API's status", async (_case, arrange, code, reason = "") => {
    arrange();
    const socket = server.open();
    await expect(closed(socket)).resolves.toEqual({ code, reason: expect.stringContaining(reason) });
    expect(mocks.forward).not.toHaveBeenCalled();
});

it.each(["https://app.fastploy.test", "null"])(
    "refuses an upgrade carrying an Origin (%s), which only a browser sends, before reading its key",
    async (origin) => {
        const socket = server.open("/api/database-tunnel/app-db", { origin });
        await expect(closed(socket)).resolves.toEqual({
            code: 4403,
            reason: "Open a database tunnel with fastploy db connect.",
        });
        expect(mocks.identity).not.toHaveBeenCalled();
        expect(mocks.forward).not.toHaveBeenCalled();
    },
);

it("says when nothing answers on the database's port in its container", async () => {
    mocks.forward.mockImplementation(async () => {
        const agent = new WebSocketServer({ port: 0, host: "127.0.0.1" });
        await once(agent, "listening");
        agent.on("connection", (socket) => socket.close(1011, "Nothing answers on port 5432 in the container"));
        const socket = await openedPaused((agent.address() as AddressInfo).port);
        socket.once("close", () => agent.close());
        return socket;
    });
    await expect(closed(server.open())).resolves.toEqual({
        code: 4400,
        reason: "Nothing answers on port 5432 in the container",
    });
});

it.each(["The Replica is not running.", "The Server of this Replica cannot be reached right now."])(
    "says why the Agent refused the forward: %s",
    async (reason) => {
        mocks.forward.mockRejectedValue(new ServiceException(reason));
        await expect(closed(server.open())).resolves.toEqual({ code: 4400, reason });
    },
);

it("keeps a long reason within what a close frame carries, without cutting a character", async () => {
    mocks.database.mockRejectedValue(new ServiceException("é".repeat(100)));
    const { code, reason } = await closed(server.open());
    expect(code).toBe(4400);
    expect(reason).toBe("é".repeat(61));
});

it("leaves other upgrades to their own handlers", async () => {
    const socket = server.open("/socket.io/");
    socket.on("error", () => undefined);
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(socket.readyState).toBe(WebSocket.CONNECTING);
    expect(mocks.identity).not.toHaveBeenCalled();
    socket.terminate();
});

it.each(["/api/database-tunnel/%FF", "/api/database-tunnel/", "//", "/elsewhere"])(
    "refuses an upgrade to %s alone, and goes on serving tunnels",
    async (path) => {
        const database = await echoingDatabase();
        await expect(upgradeStatus(server.port, path)).resolves.toBe(404);
        await echoes(server.open);
        expect(mocks.identity).toHaveBeenCalledTimes(1);
        database.stop();
    },
);

it.each([
    ["before it has a key", () => mocks.identity.mockResolvedValueOnce(null), 2 * 1024],
    ["on an open tunnel", () => undefined, 2 * 1024 * 1024],
])("closes only the connection that sends a message past the limit %s", async (_case, arrange, bytes) => {
    const database = await echoingDatabase();
    arrange();
    const socket = server.open();
    socket.once("open", () => socket.send(Buffer.alloc(bytes)));
    await closed(socket);
    await echoes(server.open);
    database.stop();
});

it("opens no WebSocket before the key was read, and survives a client that leaves meanwhile", async () => {
    const database = await echoingDatabase();
    const reading = Promise.withResolvers<typeof identity>();
    mocks.identity.mockReturnValueOnce(reading.promise);
    const client = net.connect(server.port, "127.0.0.1");
    client.on("error", () => undefined);
    client.write(
        "GET /api/database-tunnel/app-db HTTP/1.1\r\nHost: fastploy.test\r\nConnection: Upgrade\r\n" +
            "Upgrade: websocket\r\nSec-WebSocket-Version: 13\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n\r\n",
    );
    await vi.waitFor(() => expect(mocks.identity).toHaveBeenCalled());
    expect(client.bytesRead).toBe(0);
    client.resetAndDestroy();
    await once(client, "close");
    // The server hears of the reset before it answers this.
    await expect(upgradeStatus(server.port, "/elsewhere")).resolves.toBe(404);
    const ended = once(database.ended, "ended");
    reading.resolve(identity);
    await ended;
    await echoes(server.open);
    database.stop();
});

it("reads a database no faster than its client takes a dump, and loses none of it", async () => {
    const database = await echoingDatabase();
    const socket = server.open();
    await once(socket, "open");
    let received = 0;
    socket.on("message", (data: Buffer) => {
        received += data.length;
    });
    socket.pause();
    const chunk = Buffer.alloc(64 * 1024);
    for (let sent = 0; sent < 512; sent++) database.agentSide().send(chunk);
    await vi.waitFor(() => expect(database.upstream().isPaused).toBe(true));
    socket.resume();
    await vi.waitFor(() => expect(received).toBe(512 * chunk.length), { timeout: 15_000 });
    socket.close();
    database.stop();
});

it("refuses more tunnels opening at once than it keeps waiting", async () => {
    const reading = Promise.withResolvers<null>();
    mocks.identity.mockReturnValue(reading.promise);
    const waiting: WebSocket[] = [];
    // A few at a time: more than the listener's backlog at once is refused by the system.
    while (waiting.length < 200) {
        waiting.push(...Array.from({ length: 20 }, () => server.open()));
        await vi.waitFor(() => expect(mocks.identity).toHaveBeenCalledTimes(waiting.length));
    }
    await expect(closed(server.open())).resolves.toMatchObject({ code: 4429 });
    const ended = waiting.map(closed);
    reading.resolve(null);
    await Promise.all(ended);
});

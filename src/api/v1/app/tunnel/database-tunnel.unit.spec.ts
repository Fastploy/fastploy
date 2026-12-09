import { EventEmitter, once } from "node:events";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { WebSocket, WebSocketServer } from "ws";
import { ForbiddenException, ServiceException } from "@/shared/model/service.exception.model";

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

import databaseTunnel, { TUNNEL_PATH } from "./database-tunnel";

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

/**
 * A WebSocket server on the loopback that echoes upper-cased, which the mocked runtime client connects to as through
 * the gateway.
 */
async function echoingDatabase(greeting?: string) {
    const agent = new WebSocketServer({ port: 0, host: "127.0.0.1" });
    await once(agent, "listening");
    const ended = new EventEmitter();
    let agentSide: WebSocket | undefined;
    agent.on("connection", (socket) => {
        agentSide = socket;
        if (greeting) socket.send(Buffer.from(greeting));
        socket.on("message", (data) => socket.send(Buffer.from(String(data).toUpperCase())));
        socket.on("close", () => ended.emit("ended"));
    });
    const { port } = agent.address() as AddressInfo;
    mocks.forward.mockImplementation(async (_target, _port, onData: (data: Buffer) => void) => {
        const socket = new WebSocket(`ws://127.0.0.1:${port}`);
        socket.on("message", onData);
        await once(socket, "open");
        return socket;
    });
    return { ended, closeFromDatabase: () => agentSide?.close(), stop: () => agent.close() };
}

async function tunnelServer() {
    const server = createServer();
    databaseTunnel.attach(server);
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const { port } = server.address() as AddressInfo;
    const open = (path = "/api/database-tunnel/app-db", headers: Record<string, string> = {}) =>
        new WebSocket(`ws://127.0.0.1:${port}${path}`, { headers: { authorization: "Bearer fp_key", ...headers } });
    return { open, close: () => server.close() };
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
    expect(mocks.forward).toHaveBeenCalledWith(
        expect.objectContaining({ replicaId: "db-1" }),
        5432,
        expect.any(Function),
    );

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
        const socket = new WebSocket(`ws://127.0.0.1:${(agent.address() as AddressInfo).port}`);
        socket.once("close", () => agent.close());
        await once(socket, "open");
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

it("listens on /api/database-tunnel/<appId>", () => {
    expect(TUNNEL_PATH.exec("/api/database-tunnel/app-db")?.[1]).toBe("app-db");
});

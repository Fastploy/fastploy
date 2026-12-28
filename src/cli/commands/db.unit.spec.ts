import { once } from "node:events";
import { createServer, type IncomingMessage } from "node:http";
import net from "node:net";
import { type WebSocket, WebSocketServer } from "ws";
import { createTestApp } from "@/__tests__/app-test.utils";
import {
    DASHBOARD_PROJECT,
    fakeApi,
    LINK,
    memoryKeychain,
    run,
    stackService,
    stackSummary,
    tempFolder,
    tempRepository,
    testContext,
    WITHOUT_REPOSITORY,
} from "../cli-test.fixture";
import { parse } from "../main";
import { dbConnect, dbCreate, tunnelVariables } from "./db";

const stack = stackSummary({
    services: [
        stackService({ name: "web", appId: "app-web", appType: "APP", urls: [] }),
        stackService({ name: "db", appId: "app-db", appType: "POSTGRES", urls: [] }),
    ],
});
const connection = {
    appType: "POSTGRES",
    url: "postgresql://app:s3cret@127.0.0.1:5432/app",
    username: "app",
    password: "s3cret",
    database: "app",
};

/** A Fastploy that echoes every tunnel connection, or refuses it the way `refuse` says. */
async function controlPlane(refuse?: (count: number) => [code: number, reason: string] | undefined) {
    const requests: IncomingMessage[] = [];
    const http = createServer();
    const sockets = new WebSocketServer({ server: http });
    sockets.on("connection", (socket: WebSocket, request) => {
        requests.push(request);
        const refusal = refuse?.(requests.length);
        if (refusal) socket.close(...refusal);
        else socket.on("message", (data) => socket.send(data));
    });
    http.listen(0, "127.0.0.1");
    await once(http, "listening");
    const origin = `http://127.0.0.1:${(http.address() as net.AddressInfo).port}`;
    return { origin, requests, close: () => http.close() };
}

/** The Project's Apps: the file's two, a database `db create` made beside them, and one of another Environment. */
const apps = [
    createTestApp({ id: "app-web", name: "web", projectId: "project", environmentId: "environment" }),
    createTestApp({
        id: "app-db",
        name: "db",
        appType: "POSTGRES",
        projectId: "project",
        environmentId: "environment",
    }),
    createTestApp({
        id: "app-pg",
        name: "pg18",
        appType: "POSTGRES",
        projectId: "project",
        environmentId: "environment",
    }),
    createTestApp({
        id: "app-other",
        name: "staging-db",
        appType: "POSTGRES",
        projectId: "project",
        environmentId: "staging",
    }),
];

function setup(origin: string) {
    const repository = tempRepository(LINK);
    const server = fakeApi({
        "GET /api/v1/environments/environment/stack": stack,
        "GET /api/v1/apps/app-db/tunnel/connection": connection,
        "GET /api/v1/apps/app-pg/tunnel/connection": connection,
        "GET /api/v1/apps?projectId=project": apps,
    });
    const listening = Promise.withResolvers<number>();
    const context = testContext({
        cwd: repository.root,
        fetch: server.fetch,
        origin,
        keychain: memoryKeychain({ [origin]: "fp_test_key" }),
        print: (line) => {
            const port = /localhost:(\d+)$/.exec(line)?.[1] ?? JSON.parse(line).port;
            listening.resolve(Number(port));
        },
    });
    return { context, listening: listening.promise };
}

async function echo(port: number, message: string) {
    const socket = net.connect(port, "127.0.0.1");
    socket.write(message);
    const [answer] = await once(socket, "data");
    socket.end();
    return String(answer);
}

describe("db connect", () => {
    it("carries each local connection through its own authenticated WebSocket until Fastploy refuses for good", async () => {
        const fastploy = await controlPlane((count) => (count > 1 ? [4403, "This API key can only read."] : undefined));
        try {
            const { context, listening } = setup(fastploy.origin);
            const tunnel = run(dbConnect, context, "db");
            const port = await listening;
            await expect(echo(port, "SELECT 1")).resolves.toBe("SELECT 1");
            expect(fastploy.requests[0].url).toBe("/api/database-tunnel/app-db");
            expect(fastploy.requests[0].headers.authorization).toBe("Bearer fp_test_key");
            expect(fastploy.requests[0].headers["user-agent"]).toMatch(/^fastploy-cli\//);

            net.connect(port, "127.0.0.1");
            await expect(tunnel).rejects.toMatchObject({ code: "forbidden", exitCode: 3 });
            expect(context.logs).toContain("This API key can only read.");
        } finally {
            fastploy.close();
        }
    });

    it("prints where it listens as JSON, and keeps going after a refusal that only one connection met", async () => {
        const fastploy = await controlPlane((count) => {
            if (count === 1) return [4400, "db is not running. Start it, then connect again."];
            if (count === 3) return [4401, ""];
            return undefined;
        });
        try {
            const { context, listening } = setup(fastploy.origin);
            const tunnel = run(dbConnect, { ...context, json: true }, "db", "--port", "0");
            const port = await listening;
            const refused = net.connect(port, "127.0.0.1");
            await once(refused, "close");
            expect(context.logs).toContain("db is not running. Start it, then connect again.");
            await expect(echo(port, "again")).resolves.toBe("again");
            net.connect(port, "127.0.0.1");
            await expect(tunnel).rejects.toMatchObject({ code: "unauthorized", exitCode: 3 });
        } finally {
            fastploy.close();
        }
    });

    it("runs a command with DATABASE_URL and the PG variables at the tunnel, and exits with its code", async () => {
        const fastploy = await controlPlane();
        try {
            const { context } = setup(fastploy.origin);
            const script = `
                const env = process.env;
                const url = new URL(env.DATABASE_URL);
                const ok = url.hostname === "127.0.0.1" && url.port === env.PGPORT && url.password === "s3cret"
                    && env.PGHOST === "127.0.0.1" && env.PGUSER === "app" && env.PGPASSWORD === "s3cret" && env.PGDATABASE === "app";
                const socket = require("node:net").connect(Number(env.PGPORT), env.PGHOST);
                socket.write("ping");
                socket.on("data", (data) => process.exit(ok && String(data) === "ping" ? 7 : 1));`;
            const result = await run(dbConnect, context, "db", "--", process.execPath, "-e", script);
            expect(result).toEqual({ data: { service: "db", exitCode: 7 }, text: "", exitCode: 7 });
            expect(JSON.stringify([context.logs, context.printed])).not.toContain("s3cret");
        } finally {
            fastploy.close();
        }
    });

    it("says when Fastploy cannot be reached, or the command cannot run", async () => {
        const closed = await controlPlane();
        closed.close();
        const { context } = setup(closed.origin);
        const script = `require("node:net").connect(Number(process.env.PGPORT), "127.0.0.1").on("close", () => process.exit(3));`;
        const result = await run(dbConnect, context, "db", "--json", "--", process.execPath, "-e", script);
        expect(result.exitCode).toBe(3);
        expect(context.logs).toContain(
            `Cannot reach ${closed.origin} for the tunnel. Check the address and your connection.`,
        );
        await expect(run(dbConnect, context, "db", "--", "fastploy-no-such-program")).rejects.toThrow(
            "Cannot run fastploy-no-such-program",
        );
    });

    it("reaches a database of the Environment that the file does not name, such as one db create made", async () => {
        const fastploy = await controlPlane();
        try {
            const { context } = setup(fastploy.origin);
            const script = `const socket = require("node:net").connect(Number(process.env.PGPORT), "127.0.0.1"); socket.write("x"); socket.on("data", () => process.exit(5));`;
            const result = await run(dbConnect, context, "pg18", "--", process.execPath, "-e", script);
            expect(result.exitCode).toBe(5);
            expect(fastploy.requests[0].url).toBe("/api/database-tunnel/app-pg");
            await expect(run(dbConnect, context, "staging-db")).rejects.toThrow(
                "Production has no service staging-db yet; its services: web, db, pg18.",
            );
        } finally {
            fastploy.close();
        }
    });

    it.each(WITHOUT_REPOSITORY)("reaches a database without a repository, by $how", async ({ link, flags }) => {
        const fastploy = await controlPlane();
        try {
            const server = fakeApi({
                ...DASHBOARD_PROJECT,
                "GET /api/v1/apps/app-db/tunnel/connection": connection,
            });
            const context = testContext({
                cwd: tempFolder(link),
                fetch: server.fetch,
                origin: fastploy.origin,
                keychain: memoryKeychain({ [fastploy.origin]: "fp_test_key" }),
            });
            const script = `const socket = require("node:net").connect(Number(process.env.PGPORT), "127.0.0.1"); socket.write("x"); socket.on("data", () => process.exit(5));`;
            const result = await run(dbConnect, context, "db", ...flags, "--", process.execPath, "-e", script);
            expect(result.exitCode).toBe(5);
            expect(fastploy.requests[0].url).toBe("/api/database-tunnel/app-db");
        } finally {
            fastploy.close();
        }
    });

    it("refuses an App, a port that is not one, and a port already taken", async () => {
        const { context } = setup("http://127.0.0.1:1");
        await expect(run(dbConnect, context, "web")).rejects.toThrow("web is not a database.");
        await expect(run(dbConnect, context, "db", "--port", "70000")).rejects.toThrow("--port takes a port number.");
        const taken = net.createServer().listen(0, "127.0.0.1");
        await once(taken, "listening");
        const port = (taken.address() as net.AddressInfo).port;
        try {
            await expect(run(dbConnect, context, "db", "--port", String(port))).rejects.toThrow(
                `Cannot listen on 127.0.0.1:${port}`,
            );
        } finally {
            taken.close();
        }
    });

    it("leaves what follows -- to the command, and gives other engines DATABASE_URL alone", () => {
        expect(parse(dbConnect, ["db", "--json", "--", "mongosh", "--json"])).toMatchObject({
            values: { json: true },
            positionals: ["db"],
            passthrough: ["mongosh", "--json"],
        });
        const mongo = {
            ...connection,
            appType: "MONGODB",
            url: "mongodb://app:s3cret@127.0.0.1:27017/app?authSource=admin",
        };
        expect(tunnelVariables(mongo, 6000)).toEqual({
            DATABASE_URL: "mongodb://app:s3cret@127.0.0.1:6000/app?authSource=admin",
        });
    });
});

describe("db create", () => {
    function created(origin: string) {
        const repository = tempRepository(LINK);
        const server = fakeApi({
            "GET /api/v1/environments/environment/stack": stack,
            "POST /api/v1/environments/environment/databases": {
                appId: "app-pg",
                name: "PostgreSQL",
                version: { value: "19", label: "PostgreSQL 19" },
            },
            "POST /api/v1/apps/app-pg/deploy": { deploymentId: "deployment-1", status: "PENDING" },
        });
        const context = testContext({
            cwd: repository.root,
            fetch: server.fetch,
            origin,
            keychain: memoryKeychain({ [origin]: "fp_test_key" }),
        });
        return { context, calls: server.calls };
    }

    it("adds PostgreSQL on the major version asked for, and starts it", async () => {
        const { context, calls } = created("http://fastploy.test");
        const result = await run(dbCreate, context, "postgres", "--version", "19", "--name", "orders");
        expect(calls.find(({ contract }) => contract === "createDatabase")?.body).toEqual({
            engine: "postgres",
            version: "19",
            name: "orders",
        });
        expect(calls.some(({ contract }) => contract === "deployApp")).toBe(true);
        expect(result.text).toContain("Added PostgreSQL (PostgreSQL 19) to");
        expect(result.text).toMatch(/fastploy logs PostgreSQL --deployment\.$/);
    });

    it("names the Environment in the command it suggests", async () => {
        const server = fakeApi({
            ...DASHBOARD_PROJECT,
            "POST /api/v1/environments/environment/databases": { appId: "app-pg", name: "orders", version: null },
            "POST /api/v1/apps/app-pg/deploy": { deploymentId: "deployment-1", status: "PENDING" },
        });
        const context = testContext({ cwd: tempFolder(), fetch: server.fetch });
        const named = ["--project", "Shop", "--environment", "production"];
        expect((await run(dbCreate, context, "postgres", ...named)).text).toMatch(
            /fastploy logs orders --deployment --project Shop --environment production\.$/,
        );
    });

    it("sends the version and only the size asked for, CPU in millicores and sizes in MB", async () => {
        const { context, calls } = created("http://fastploy.test");
        await run(
            dbCreate,
            context,
            "mysql",
            "--version",
            "8.4",
            "--cpu",
            "0.5",
            "--memory",
            "none",
            "--volume",
            "20GB",
        );
        expect(calls.find(({ contract }) => contract === "createDatabase")?.body).toEqual({
            engine: "mysql",
            version: "8.4",
            size: { cpuReservation: 500, memoryReservation: null, volumeSize: 20_480 },
        });
        await run(dbCreate, context, "redis", "--memory", "1GB");
        expect(calls.filter(({ contract }) => contract === "createDatabase")[1]?.body).toEqual({
            engine: "redis",
            size: { memoryReservation: 1_024 },
        });
    });

    it.each([
        [["oracle"], "Name the engine: postgres, mysql, mariadb, mongodb, clickhouse, redis."],
        [["mysql", "--version", "5.7"], "Fastploy runs MySQL 9.7 or MySQL 8.4."],
        [["postgres", "--version", "17"], "Fastploy runs PostgreSQL 18 or PostgreSQL 19."],
        [["redis", "--cpu", "half"], "--cpu takes cores, such as 0.5, or none."],
        [["redis", "--cpu", "0.01"], "Reserve at least 0.1 CPU, or none."],
        [["redis", "--memory", "lots"], "--memory takes a size such as 512MB or 20GB."],
        [["redis", "--volume", "100MB"], "A Volume needs at least 1 GB."],
    ])("refuses %j before calling Fastploy", async (args, message) => {
        const { context, calls } = created("http://fastploy.test");
        await expect(run(dbCreate, context, ...args)).rejects.toThrow(message);
        expect(calls).toHaveLength(0);
    });
});

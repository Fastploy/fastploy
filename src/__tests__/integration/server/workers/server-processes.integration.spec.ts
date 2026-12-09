import { type ChildProcess, execFileSync, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { chmodSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { createServer as createHttpServer } from "node:http";
import { connect as connectTcp, createServer, type Socket as TcpSocket } from "node:net";
import path from "node:path";
import type { PrismaClient } from "@prisma/client";
import { Client } from "pg";
import { io as connectSocket, type Socket } from "socket.io-client";
import {
    createPrismaTestContext,
    createTestOrganizationAndCompute,
    createTestProjectAndEnvironment,
} from "@/__tests__/prisma-test.utils";
import userService from "@/server/auth/user.service";
import { liveChangeSignal } from "@/server/signals/live-change.signal";
import { closeListenConnection } from "@/server/signals/notify";
import stackService from "@/server/stacks/stack.service";
import type { LiveChange, LiveSubscribeAnswer } from "@/shared/api/live";
import { joinLiveRoom, type LiveRoomRead, onLiveRoomsRead, resetLiveRooms } from "@/web/lib/api/live-rooms";

/**
 * The built server (`tools/build-server.mjs`, as `yarn build` makes dist/main.mjs) in processes of its own, on the
 * test's database: one process with every role, and an API and a worker apart. Vite serves the dashboard in development
 * mode, which needs no `vite build`. No Compute has an Agent, so what a worker asks of a Server fails as against a
 * Compute that is offline.
 */
const ROOT = process.cwd();
const BUILD = path.join(ROOT, "tmp", `server-processes-${randomUUID()}`);
const GATEWAY_KEY = "g".repeat(48);
const STARTUP_MS = 150_000;

type Server = { child: ChildProcess; output: string[]; port: number; exited: Promise<number | null> };

async function freePort(): Promise<number> {
    const server = createServer();
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    await new Promise((resolve) => server.close(resolve));
    if (!address || typeof address === "string") throw new Error("No port.");
    return address.port;
}

function start(role: "all" | "api" | "worker", port: number, env: Record<string, string> = {}): Server {
    const tokenFile = path.join(BUILD, "cloudflare-token");
    const child = spawn(process.execPath, [path.join(BUILD, "main.mjs")], {
        cwd: ROOT,
        env: {
            ...process.env,
            ...env,
            NODE_ENV: "development",
            FP_ROLE: role,
            PORT: String(port),
            PUBLIC_URL: `http://localhost:${port}`,
            FP_PLATFORM_DOMAIN: "apps.example.test",
            FP_CLOUDFLARE_ZONE_ID: "0123456789abcdef0123456789abcdef",
            FP_CLOUDFLARE_DNS_API_TOKEN_FILE: tokenFile,
            FP_START_AGENT_GATEWAY: "false",
            // Production requires a dead-man check; an empty data: URL answers its pings without leaving the machine.
            FP_DEAD_MAN_URL: "data:,",
            FP_AGENT_GATEWAY_KEY: GATEWAY_KEY,
            FP_STORAGE_ROOT: path.join(BUILD, `storage-${port}`),
            BETTER_AUTH_SECRET: "server-processes-secret-server-processes",
        },
        stdio: ["ignore", "pipe", "pipe"],
    });
    const output: string[] = [];
    const collect = (chunk: Buffer) => output.push(...chunk.toString().split("\n"));
    child.stdout?.on("data", collect);
    child.stderr?.on("data", collect);
    const exited = new Promise<number | null>((resolve) => child.once("exit", (code) => resolve(code)));
    return { child, output, port, exited };
}

async function health(port: number): Promise<{ status: number; body: string }> {
    const response = await fetch(`http://127.0.0.1:${port}/api/health`, { signal: AbortSignal.timeout(60_000) });
    return { status: response.status, body: await response.text() };
}

async function stop(server: Server) {
    if (server.child.exitCode === null) server.child.kill("SIGTERM");
    await server.exited;
}

describe("the built server in processes of its own", () => {
    const ctx = createPrismaTestContext("server-processes");
    const db = () => ctx.getDataAccess().client;
    const servers: Server[] = [];

    beforeAll(() => {
        mkdirSync(BUILD, { recursive: true });
        execFileSync(process.execPath, [path.join(ROOT, "tools/build-server.mjs"), BUILD]);
        const tokenFile = path.join(BUILD, "cloudflare-token");
        writeFileSync(tokenFile, "cloudflare-token-for-the-server-processes-test");
        chmodSync(tokenFile, 0o600);
    }, 120_000);
    afterEach(async () => {
        for (const server of servers.splice(0)) await stop(server);
    });
    afterAll(async () => {
        await closeListenConnection();
        rmSync(BUILD, { recursive: true, force: true });
    });

    /** Ends the worker lock's backend (the two-integer advisory lock), as a dropped connection would. */
    const killWorkerLock = () =>
        db().$executeRawUnsafe(`SELECT pg_terminate_backend(pid) FROM pg_locks
            WHERE locktype = 'advisory' AND objsubid = 2 AND granted
                AND database = (SELECT oid FROM pg_database WHERE datname = current_database())`);

    /** A Stack deployment a request queued, which only a worker runs. */
    async function queueStackDeployment(label: string) {
        const { organization, compute } = await createTestOrganizationAndCompute(label);
        const { project, environment } = await createTestProjectAndEnvironment(label, organization.id, compute.id);
        const saved = await stackService.importCompose(
            organization.id,
            {
                projectId: project.id,
                environmentId: environment.id,
                name: label,
                envFile: "",
                source: { sourceType: "INLINE", sourceYaml: "services:\n  web:\n    image: nginx:1.29-alpine\n" },
            },
            randomUUID(),
        );
        return stackService.createReleaseAndDeploy(organization.id, saved.stackId);
    }

    const claimed = (id: string) =>
        vi.waitFor(
            async () =>
                expect(
                    (await db().stackDeployment.findUniqueOrThrow({ where: { id }, select: { status: true } })).status,
                ).not.toBe("PENDING"),
            { timeout: 60_000, interval: 500 },
        );

    it("with FP_ROLE=all: is healthy, runs a queued deployment, and leads again after its worker lock's connection died", {
        timeout: 300_000,
    }, async () => {
        const server = start("all", await freePort());
        servers.push(server);
        await vi.waitFor(async () => expect((await health(server.port)).status).toBe(200), {
            timeout: STARTUP_MS,
            interval: 1_000,
        });

        const deployment = await queueStackDeployment("all-roles");
        await claimed(deployment.id);

        await killWorkerLock();
        await vi.waitFor(
            () =>
                expect(server.output.filter((line) => line.includes("This worker is the active one."))).toHaveLength(2),
            { timeout: 60_000, interval: 500 },
        );
        expect(server.output.join("\n")).toContain("Lost the worker lock; stopping the jobs before leading again.");
        await vi.waitFor(async () => expect((await health(server.port)).status).toBe(200), { timeout: 60_000 });
        expect(server.child.exitCode).toBeNull();
    });

    it("as an API and a worker apart: the API waits for the worker's heartbeat, signals it, and a worker that lost its lock exits", {
        timeout: 300_000,
    }, async () => {
        const api = start("api", await freePort());
        servers.push(api);
        await vi.waitFor(async () => expect((await health(api.port)).body).toContain("heartbeat"), {
            timeout: STARTUP_MS,
            interval: 1_000,
        });
        expect(api.output.join("\n")).not.toContain("This worker is the active one.");

        const worker = start("worker", await freePort());
        servers.push(worker);
        await vi.waitFor(async () => expect((await health(api.port)).status).toBe(200), {
            timeout: STARTUP_MS,
            interval: 1_000,
        });

        // A request queues a deployment; the worker runs it.
        const deployment = await queueStackDeployment("api-and-worker-stack");
        await claimed(deployment.id);

        await killWorkerLock();
        expect(await worker.exited).toBe(1);
        expect(worker.output.join("\n")).toContain("Lost the worker lock; exiting");
        await vi.waitFor(async () => expect((await health(api.port)).body).toContain("heartbeat"), {
            timeout: 90_000,
            interval: 2_000,
        });
    });

    it("as an API and a worker apart: a change the worker makes reaches a page on the API, once, and none is lost when a connection breaks", {
        timeout: 480_000,
    }, async () => {
        const gateway = await offlineAgentGateway();
        onTestFinished(gateway.stop);
        // The worker reaches PostgreSQL through a proxy that can leave a statement unanswered, as a half-open
        // connection does: no error, no answer.
        const proxy = await postgresProxy(new URL(process.env.DATABASE_URL ?? ""));
        onTestFinished(proxy.stop);
        const apiPort = await freePort();
        let api = start("api", apiPort);
        servers.push(api);
        await vi.waitFor(async () => expect((await health(api.port)).body).toContain("heartbeat"), {
            timeout: STARTUP_MS,
            interval: 1_000,
        });

        // Someone with two Stacks, whose page on the API watches both.
        const email = "live@example.com";
        const password = "live-changes-Passw0rd-2026";
        const { organization } = await userService.registerUser(email, password, { emailVerified: true });
        const compute = await db().compute.create({
            data: { organizationId: organization.id, name: "Live Compute", status: "READY" },
        });
        const { project, environment } = await createTestProjectAndEnvironment("live", organization.id, compute.id);
        const importStack = async (name: string) =>
            (
                await stackService.importCompose(
                    organization.id,
                    {
                        projectId: project.id,
                        environmentId: environment.id,
                        name,
                        envFile: "",
                        source: {
                            sourceType: "INLINE",
                            sourceYaml: `services:\n  ${name}:\n    image: nginx:1.29-alpine\n`,
                        },
                    },
                    randomUUID(),
                )
            ).stackId;
        const first = await importStack("first");
        const second = await importStack("second");
        const third = await importStack("third");
        const observer = await observeLiveChanges();
        onTestFinished(observer.stop);
        const page = await openLivePage(api.port, await signIn(api.port, email, password));
        onTestFinished(() => void page.socket.disconnect());
        expect(await page.subscribe({ topic: "stack", id: first })).toBe("joined");
        expect(await page.subscribe({ topic: "stack", id: second })).toBe("joined");
        expect(await page.subscribe({ topic: "stack", id: randomUUID() })).toBe("refused");

        // A request queues a deployment, which only the worker runs: nothing reaches the page yet.
        const queued = await stackService.createReleaseAndDeploy(organization.id, first);
        await delivered(observer, page, { topic: "stack", id: first });
        expect(observer.changes.filter((change) => change.id === first)).toEqual([]);
        expect(page.changes).toEqual([]);

        // The worker, which may never load Socket.IO, runs it: each change it sends reaches the page, once.
        const worker = start("worker", await freePort(), {
            NODE_OPTIONS: `--import=${path.join(ROOT, "e2e/support/worker-without-socket-io.mjs")}`,
            FP_AGENT_GATEWAY_INTERNAL_URL: gateway.url,
            DATABASE_URL: proxy.url,
        });
        servers.push(worker);
        await vi.waitFor(
            async () =>
                expect(
                    (
                        await db().stackDeployment.findUniqueOrThrow({
                            where: { id: queued.id },
                            select: { status: true },
                        })
                    ).status,
                ).not.toBe("PENDING"),
            { timeout: STARTUP_MS, interval: 500 },
        );
        await vi.waitFor(() => expect(page.changes).toContainEqual({ topic: "stack", id: first }), { timeout: 10_000 });
        await runEnded(db(), queued.id);
        await delivered(observer, page, { topic: "stack", id: first });
        expect(page.changes).toEqual(stackChanges(observer.changes));
        expect(worker.output.join("\n")).not.toContain("only the API process serves Socket.IO");

        // The API's listening connection breaks: changes sent meanwhile are lost, so the page's rooms hear that
        // they should read again, once each, though nothing changed. Only this database's: the specs share one
        // PostgreSQL server, and another spec's worker counts a broken connection in its heartbeat.
        observer.changes.length = 0;
        page.changes.length = 0;
        await db().$executeRawUnsafe(
            `SELECT pg_terminate_backend(pid) FROM pg_stat_activity
            WHERE datname = current_database() AND application_name = 'fastploy-listen'`,
        );
        await vi.waitFor(
            () => expect(api.output.join("\n")).toContain("The listening connection to PostgreSQL broke"),
            { timeout: 30_000 },
        );
        await vi.waitFor(() => expect(page.changes).toHaveLength(2), { timeout: 30_000 });
        await delivered(observer, page, { topic: "stack", id: first });
        expect(observer.changes).toEqual([]);
        expect(page.changes).toEqual(
            expect.arrayContaining([
                { topic: "stack", id: first },
                { topic: "stack", id: second },
            ]),
        );
        expect(page.changes).toHaveLength(2);

        // The worker's connection that sends signals stops answering without breaking: its statement goes unanswered,
        // so the worker sends it again on a new connection, and each change still reaches the page once.
        observer.changes.length = 0;
        page.changes.length = 0;
        proxy.leaveNextNotifyUnanswered();
        const next = await stackService.createReleaseAndDeploy(organization.id, second);
        await vi.waitFor(() => expect(proxy.unanswered()).toBe(1), { timeout: 60_000, interval: 250 });
        await vi.waitFor(() => expect(page.changes).toContainEqual({ topic: "stack", id: second }), {
            timeout: 30_000,
        });
        expect(worker.output.join("\n")).toContain("Sending signals failed; sending them again on a new connection.");
        expect(
            (await db().stackDeployment.findUniqueOrThrow({ where: { id: next.id }, select: { status: true } })).status,
        ).not.toBe("PENDING");
        await runEnded(db(), next.id);
        await delivered(observer, page, { topic: "stack", id: second });
        expect(page.changes).toEqual(stackChanges(observer.changes));

        // The API restarts while the worker changes a Stack a page watches: the change is lost with the API, so the
        // page, once its socket reconnected and the API joined its room again, reads what the room covers.
        const reads: LiveRoomRead[] = [];
        const reconnecting = openReconnectingPage(apiPort, await signIn(apiPort, email, password));
        onTestFinished(reconnecting.close);
        onLiveRoomsRead((due) => reads.push(...due));
        joinLiveRoom(reconnecting.socket, { topic: "stack", id: third });
        // The first join reads too: what changed before it was not heard.
        await vi.waitFor(
            () => expect(reads).toEqual([{ subscription: { topic: "stack", id: third }, reconnected: false }]),
            {
                timeout: 30_000,
            },
        );
        await stop(api);
        const whileDown = await stackService.createReleaseAndDeploy(organization.id, third);
        await vi.waitFor(
            async () =>
                expect(
                    (
                        await db().stackDeployment.findUniqueOrThrow({
                            where: { id: whileDown.id },
                            select: { status: true },
                        })
                    ).status,
                ).not.toBe("PENDING"),
            { timeout: 60_000, interval: 500 },
        );
        api = start("api", apiPort);
        servers.push(api);
        await vi.waitFor(
            () => expect(reads).toContainEqual({ subscription: { topic: "stack", id: third }, reconnected: true }),
            { timeout: STARTUP_MS, interval: 500 },
        );
        expect(reconnecting.changes.filter((change) => change.id === third)).toEqual([]);
        expect(reads).toHaveLength(2);
    });
});

/**
 * A page of the dashboard, with the live rooms the browser keeps (`live-rooms.ts`) on a socket that reconnects on
 * its own, as `liveChangesSocket` does.
 */
function openReconnectingPage(port: number, cookie: string) {
    const socket: Socket = connectSocket(`http://127.0.0.1:${port}/live-changes`, {
        transports: ["websocket"],
        extraHeaders: { origin: `http://localhost:${port}`, cookie },
        reconnectionDelay: 500,
        reconnectionDelayMax: 2_000,
    });
    const changes: LiveChange[] = [];
    socket.on("changed", (change: LiveChange) => changes.push(change));
    return {
        socket,
        changes,
        close: () => {
            resetLiveRooms();
            socket.disconnect();
        },
    };
}

/**
 * A TCP proxy in front of PostgreSQL. `leaveNextNotifyUnanswered` makes it hold back the next statement a
 * `fastploy-notify` connection sends, without closing the connection, as a half-open connection does.
 */
async function postgresProxy(target: URL) {
    const state = { holdNotify: 0, held: 0 };
    const sockets = new Set<TcpSocket>();
    const server = createServer((client) => {
        const upstream = connectTcp(Number(target.port || 5432), target.hostname);
        sockets.add(client).add(upstream);
        let notifier: boolean | undefined;
        client.on("data", (chunk: Buffer) => {
            // The startup message names the connection.
            notifier ??= chunk.includes("fastploy-notify");
            if (notifier && state.holdNotify > 0 && chunk.includes("pg_notify")) {
                state.holdNotify -= 1;
                state.held += 1;
                return;
            }
            upstream.write(chunk);
        });
        upstream.on("data", (chunk: Buffer) => client.write(chunk));
        for (const [socket, other] of [
            [client, upstream],
            [upstream, client],
        ] as const) {
            socket.on("error", () => other.destroy());
            socket.on("close", () => other.destroy());
        }
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("No port.");
    const url = new URL(target);
    url.hostname = "127.0.0.1";
    url.port = String(address.port);
    return {
        url: url.toString(),
        leaveNextNotifyUnanswered: () => {
            state.holdNotify = 1;
        },
        unanswered: () => state.held,
        stop: () =>
            new Promise<void>((resolve) => {
                for (const socket of sockets) socket.destroy();
                server.close(() => resolve());
            }),
    };
}

/**
 * Waits until every change sent before it has reached `observer` and, through the API, `page`. It sends a marker to
 * `room`, which the page is in, waits until both received it, and takes it off both lists. PostgreSQL delivers
 * notifications in the order they committed, the API tells a room in the order it hears, and this process sends its
 * signals in the order it published them, so whatever was sent before the marker arrived before it.
 */
async function delivered(
    observer: { changes: LiveChange[] },
    page: { changes: LiveChange[] },
    room: { topic: "stack"; id: string },
) {
    const marker: LiveChange = { ...room, projectId: `marker-${randomUUID()}` };
    await liveChangeSignal.publish(marker);
    const received = (changes: LiveChange[]) =>
        changes.findIndex((change) => "projectId" in change && change.projectId === marker.projectId);
    await vi.waitFor(
        () => {
            expect(received(observer.changes)).toBeGreaterThanOrEqual(0);
            expect(received(page.changes)).toBeGreaterThanOrEqual(0);
        },
        { timeout: 30_000 },
    );
    for (const changes of [observer.changes, page.changes]) changes.splice(received(changes), 1);
}

/**
 * Waits until no process holds the lock the worker runs Stack deployment `id` under (`stack-deployment-runner`):
 * its run ended, and with it every change the run sent.
 */
async function runEnded(database: Pick<PrismaClient, "$queryRaw">, id: string) {
    const key = `fastploy:stack-deployment:${id}`;
    await vi.waitFor(
        async () => {
            const [{ held }] = await database.$queryRaw<{ held: boolean }[]>`
                SELECT EXISTS (
                    SELECT 1 FROM pg_locks
                    WHERE locktype = 'advisory' AND ((classid::bigint << 32) | objid::bigint) = hashtextextended(${key}, 0)
                ) AS held`;
            expect(held).toBe(false);
        },
        { timeout: 60_000, interval: 250 },
    );
}

/** The changes to Stacks: the page joined only Stacks' rooms, while the Apps a Stack deploys change too. */
const stackChanges = (changes: LiveChange[]) => changes.filter((change) => change.topic === "stack");

/** Every change sent on `fastploy_live_change`, as PostgreSQL delivers it to a listener of its own. */
async function observeLiveChanges() {
    const client = new Client({ connectionString: process.env.DATABASE_URL, application_name: "live-change-observer" });
    const changes: LiveChange[] = [];
    client.on("notification", ({ payload }) => changes.push(JSON.parse(payload ?? "null") as LiveChange));
    await client.connect();
    await client.query("LISTEN fastploy_live_change");
    return { changes, stop: () => client.end() };
}

/** The session cookie of someone who signed in on the API. */
async function signIn(port: number, email: string, password: string) {
    const response = await fetch(`http://127.0.0.1:${port}/api/auth/sign-in/email`, {
        method: "POST",
        headers: { "content-type": "application/json", origin: `http://localhost:${port}` },
        body: JSON.stringify({ email, password }),
    });
    expect(response.status).toBe(200);
    return response.headers
        .getSetCookie()
        .map((cookie) => cookie.split(";")[0])
        .join("; ");
}

/** A page's `/live-changes` socket on the API, and the changes it received. */
async function openLivePage(port: number, cookie: string) {
    const socket: Socket = connectSocket(`http://127.0.0.1:${port}/live-changes`, {
        transports: ["websocket"],
        extraHeaders: { origin: `http://localhost:${port}`, cookie },
        reconnection: false,
    });
    const changes: LiveChange[] = [];
    socket.on("changed", (change: LiveChange) => changes.push(change));
    await new Promise<void>((resolve, reject) => {
        socket.once("connect", resolve);
        socket.once("connect_error", reject);
    });
    return {
        socket,
        changes,
        subscribe: (subscription: { topic: "stack"; id: string }) =>
            socket.timeout(10_000).emitWithAck("subscribe", subscription) as Promise<LiveSubscribeAnswer>,
    };
}

/** The Agent gateway with no Agent connected, which the worker reaches its Compute through. */
async function offlineAgentGateway() {
    const server = createHttpServer((_request, response) =>
        response.writeHead(503, { "content-type": "text/plain" }).end("Compute Agent is offline.\n"),
    );
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("No port.");
    return {
        url: `http://127.0.0.1:${address.port}`,
        stop: async () => {
            server.closeAllConnections();
            await new Promise((resolve) => server.close(resolve));
        },
    };
}

import { createHash, randomBytes } from "node:crypto";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { type WebSocket, WebSocketServer } from "ws";
import type * as z from "zod";
import {
    enrollTestServer,
    openTestSession,
    type TestServerIdentity,
    testServerIdentity,
} from "@/__tests__/agent-identity-test.utils";
import { createTestOrganizationAndCompute } from "@/__tests__/prisma-test.utils";
import { handleAgentV1Request } from "@/api/agent/v1";
import dataAccess from "@/server/adapters/db.client";
import { gatewayKey } from "@/server/compute/gateway-key.utils";
import { AGENT_CAPABILITIES, type AgentCapability } from "@/shared/agent-protocol/v1/capabilities";
import type { AgentProgress } from "@/shared/agent-protocol/v1/enroll";
import {
    AGENT_WORK_KINDS,
    type AgentWorkItem,
    agentWorkListZodModel,
    agentWorkZodModel,
} from "@/shared/agent-protocol/v1/index";
import type { AgentProxyStats } from "@/shared/agent-protocol/v1/proxy";
import {
    type AgentContainerStatus,
    type AgentCronRun,
    type AgentExecExit,
    type AgentImageResolved,
    type AgentLeaseReport,
    type AgentLogEntry,
    type AgentRuntimeReport,
    type AgentRuntimeStats,
    agentExecRequestZodModel,
    agentImageResolveZodModel,
} from "@/shared/agent-protocol/v1/runtime";
import type { agentResultZodModel } from "@/shared/agent-protocol/v1/work";

type AgentResult = z.infer<typeof agentResultZodModel>;
type ExecRequest = z.infer<typeof agentExecRequestZodModel>;

/** How the fake Agent answers a work item: its journalled state, or an HTTP status it refuses the item with. */
type FakeWorkAnswer = Pick<AgentResult, "state"> & Partial<Pick<AgentResult, "data" | "error">>;

/** A stream request the fake Agent served, as runtime-client.ts sent it. */
type FakeStreamRequest = { stream: "logs" | "archive" | "exec"; replica: string; query: URLSearchParams };

/** What the fake Agent's streams answer: each returns what the stream sends, or an HTTP status to refuse it with. */
type FakeStreams = {
    /** `GET /v1/runtime/stats`: the Server's and its containers' counters and gauges. */
    stats(): AgentRuntimeStats | number;
    /** `GET /v1/proxy/stats`: what its fastploy-proxy counted. */
    proxyStats(): AgentProxyStats | number;
    /**
     * `POST /v1/runtime/images/resolve`: the digest an image's tag names, read from its registry with the credential
     * the request sealed to this Server, here opened (null without one).
     */
    resolveImage(
        image: string,
        credential: { host: string; username: string; password: string } | null,
    ): AgentImageResolved | number;
    logs(replica: string, query: URLSearchParams): AgentLogEntry[] | number;
    archive(replica: string, path: string): Uint8Array | number;
    exec(
        replica: string,
        request: ExecRequest,
        output: { stdout(data: string): void; stderr(data: string): void },
    ): AgentExecExit | Promise<AgentExecExit>;
};

/**
 * The Compute's registry behind the Agent's agent:80/v1/system/registry/: the request as the gateway passes it on, its
 * path under the prefix with its query, and the answer.
 */
export type FakeRegistry = (request: {
    method: string;
    path: string;
    headers: Record<string, string>;
    body: Buffer;
}) => Promise<Response>;

const CHANNEL = { stdin: 0, stdout: 1, stderr: 2, exit: 3 } as const;
const REGISTRY_PATH = /^\/server\/([^/]+)\/agent\/v1\/system\/registry\/(.*)$/;
const STREAM_PATH = /^\/server\/([^/]+)\/agent\/v1\/runtime\/(?:containers|tasks)\/([^/]+)\/(logs|archive|exec)$/;
const WORK_PATH = /^\/server\/([^/]+)\/agent\/v1\/work$/;
const STATS_PATH = /^\/server\/([^/]+)\/agent\/v1\/(runtime|proxy)\/stats$/;
const RESOLVE_PATH = /^\/server\/([^/]+)\/agent\/v1\/runtime\/images\/resolve$/;

/** The data a kind's result must carry (AGENT_WORK_KINDS[kind].result), as an Agent that applied it would send. */
const APPLIED_DATA: Partial<Record<AgentWorkItem["kind"], AgentResult["data"]>> = {
    "security.desired": { sshPasswordKept: false },
    "mesh.config": { reverted: [] },
};

/**
 * The event journal of a Server's Agent (agent/internal/runtime/events.go), scripted: it numbers events within its
 * epoch and builds `report.runtime` batches without sending them, so a spec sends, drops, repeats or reorders them.
 * `digest` is the SHA-256 of the containers' state sorted by Replica; the control plane only compares it with itself.
 */
export class FakeRuntimeJournal {
    epoch = randomBytes(16).toString("hex");
    sequence = 0;
    revision: string | null = null;
    healthy = true;
    /** What the Server is short of, as its heartbeat says. */
    pressure = { memory: false, disk: false, pids: false };
    readonly containers = new Map<string, AgentContainerStatus>();
    /** What its heartbeats say of the lease. */
    lease: AgentLeaseReport = { watchingMs: 3_600_000, contacts: [], epochs: [], generation: 0 };

    /** A batch of events, each a Replica's container now, or null once it left the document; the journal moves on. */
    events(changes: { replica: string; container: AgentContainerStatus | null }[], at = new Date()) {
        const events = changes.map(({ replica, container }) => {
            if (container) this.containers.set(replica, container);
            else this.containers.delete(replica);
            this.sequence += 1;
            return { sequence: this.sequence, at: at.toISOString(), replica, container };
        });
        return this.report("events", { events });
    }

    snapshot() {
        return this.report("snapshot", { containers: this.sorted() });
    }

    /**
     * A heartbeat with the lease's report: the journal's own (`lease`, watching for an hour with no contacts and no
     * epochs) or one the spec gives.
     */
    heartbeat(lease: AgentLeaseReport = this.lease, cronRuns: AgentCronRun[] = []) {
        return this.report("heartbeat", { lease, cronRuns });
    }

    /** The journal could not be read: a new epoch, as a fresh Agent's. */
    restart() {
        this.epoch = randomBytes(16).toString("hex");
        this.sequence = 0;
    }

    private sorted() {
        return [...this.containers.values()].sort((a, b) => a.id.localeCompare(b.id));
    }

    private report(kind: AgentRuntimeReport["kind"], body: Partial<AgentRuntimeReport>): AgentRuntimeReport {
        return {
            kind,
            epoch: this.epoch,
            sequence: this.sequence,
            sentAt: new Date().toISOString(),
            healthy: this.healthy,
            pressure: { ...this.pressure },
            digest: createHash("sha256").update(JSON.stringify(this.sorted())).digest("hex"),
            revisions: { workloads: this.revision },
            events: [],
            containers: [],
            lease: null,
            cronRuns: [],
            ...body,
        };
    }
}

/**
 * One fake Server's Agent: what it received, how it answers work and streams, and its signed requests through the
 * real `/api/agent/v1` handlers.
 */
export class FakeServer {
    /** Every work item the Agent received, in order: pushed through its session or listed by `pull`. */
    readonly received: AgentWorkItem[] = [];
    readonly streamRequests: FakeStreamRequest[] = [];
    readonly journal = new FakeRuntimeJournal();
    /** The answer to an item it has not journalled yet. Documents are applied, operations start running. */
    answer: (item: AgentWorkItem) => FakeWorkAnswer | number = (item) =>
        AGENT_WORK_KINDS[item.kind].document
            ? { state: "SUCCEEDED", data: APPLIED_DATA[item.kind] ?? null }
            : { state: "RUNNING" };
    /** False: its gateway answers 503, as for a Server whose session dropped. */
    reachable = true;
    /** Runs before the gateway hands a pushed item to the Agent, which waits for it, as a slow Agent would. */
    beforeTake?: (item: AgentWorkItem) => Promise<void>;
    streams: Partial<FakeStreams> = {};
    /** The Compute's registry this Server runs, if it runs it; without one, the Agent answers 404. */
    registry?: FakeRegistry;
    /** The journal: each item's state, answered again when it is delivered again. */
    private readonly results = new Map<string, AgentResult>();

    private readonly addresses = new Map<string, string>();

    constructor(
        readonly id: string,
        readonly identity: TestServerIdentity = testServerIdentity(),
        private readonly containerSubnet = "10.42.0.0/23",
    ) {}

    /** In the Server's container subnet: a Replica keeps the one it first got, and no two share one. */
    addressOf(replicaId: string) {
        const known = this.addresses.get(replicaId);
        if (known) return known;
        const address = this.containerSubnet.replace(/\d+\/\d+$/, String(this.addresses.size + 2));
        this.addresses.set(replicaId, address);
        return address;
    }

    /** Every revision of each document it received, in order, optionally of one kind. */
    documents<K extends AgentWorkItem["kind"]>(kind?: K) {
        return this.received.filter(
            (item): item is Extract<AgentWorkItem, { kind: K }> =>
                item.revision !== null && (kind === undefined || item.kind === kind),
        );
    }

    /** Each operation once, as first delivered: the control plane delivers one again when the Agent's answer is late. */
    operations<K extends AgentWorkItem["kind"]>(kind?: K) {
        const first = new Map<string, AgentWorkItem>();
        for (const item of this.received) if (item.revision === null && !first.has(item.id)) first.set(item.id, item);
        return [...first.values()].filter(
            (item): item is Extract<AgentWorkItem, { kind: K }> => kind === undefined || item.kind === kind,
        );
    }

    latest<K extends AgentWorkItem["kind"]>(kind: K) {
        return this.documents(kind).at(-1);
    }

    /**
     * `GET /v1/work`, signed, as after a welcome: every pending item, recorded as received and answered like a push,
     * each answer sent to `POST /v1/results` (an item refused with a status sends none).
     */
    async pull() {
        const response = await this.signed("/v1/work", { method: "GET" });
        if (response.status !== 200) throw new Error(`GET /v1/work answered ${response.status}`);
        const { work } = agentWorkListZodModel.parse(await response.json());
        for (const item of work) {
            const result = this.take(item);
            if (typeof result !== "number") await this.sendResult(result);
        }
        return work;
    }

    /**
     * Runs a `task.run` item as the Agent's tasks do: a RUNNING result with its address once it started, then its end:
     * SUCCEEDED for exit code 0, FAILED with why otherwise.
     */
    async runTask(
        item: AgentWorkItem,
        end: {
            exitCode?: number | null;
            error?: string;
            oomKilled?: boolean;
            timedOut?: boolean;
            cancelled?: boolean;
            fenced?: boolean;
            lost?: boolean;
        } = {},
        address = this.addressOf(item.id),
    ) {
        const flags = {
            oomKilled: end.oomKilled ?? false,
            timedOut: end.timedOut ?? false,
            cancelled: end.cancelled ?? false,
            fenced: end.fenced ?? false,
            lost: end.lost ?? false,
        };
        const running = { address, exitCode: null, oomKilled: false, timedOut: false, cancelled: false, fenced: false };
        const started = await this.sendResult({
            workId: item.id,
            attempt: 1,
            state: "RUNNING",
            output: null,
            error: null,
            data: running,
        });
        const exitCode = end.exitCode === undefined ? 0 : end.exitCode;
        const failed = exitCode !== 0;
        const error = failed ? (end.error ?? `The command exited with code ${exitCode}.`) : null;
        const ended = await this.sendResult({
            workId: item.id,
            attempt: 1,
            state: failed ? "FAILED" : "SUCCEEDED",
            output: null,
            error,
            data: { address, exitCode, ...flags },
        });
        return { started, ended };
    }

    /** `POST /v1/results`, signed: a later state of an item, which the Agent's journal keeps. */
    async sendResult(result: AgentResult) {
        this.results.set(result.workId, result);
        return this.post("/v1/results", result);
    }

    /** `POST /v1/reports/runtime`, signed: a batch the journal built, or any body. */
    report(report: AgentRuntimeReport | object) {
        return this.post("/v1/reports/runtime", report);
    }

    /** `POST /v1/reports/storage`, signed: the volume filesystem and its images. */
    storageReport(report: object) {
        return this.post("/v1/reports/storage", report);
    }

    /** `POST /v1/reports/security`, signed: how the Server is protected. */
    securityReport(report: object) {
        return this.post("/v1/reports/security", report);
    }

    /** `POST /v1/progress`, signed: a step of its installation. */
    progress(progress: AgentProgress) {
        return this.post("/v1/progress", progress);
    }

    /** Records a delivered item and answers it from the journal, or with `answer` the first time. */
    take(item: AgentWorkItem): AgentResult | number {
        this.received.push(item);
        const journalled = this.results.get(item.id);
        if (journalled) return journalled;
        const answer = this.answer(item);
        if (typeof answer === "number") return answer;
        const result = { workId: item.id, attempt: 1, output: null, error: null, data: null, ...answer };
        this.results.set(item.id, result);
        return result;
    }

    private async post(target: string, body: unknown) {
        const response = await this.signed(target, { body: JSON.stringify(body) });
        return { status: response.status, body: (await response.json()) as unknown };
    }

    private signed(target: string, options: { method?: string; body?: string }) {
        return handleAgentV1Request(this.identity.signedRequest(this.id, target, options).request);
    }
}

/**
 * A stand-in for the Agent gateway's internal API and the Agents behind it: `POST /server/{id}/agent/v1/work` as
 * agent-work.service.ts delivers, and the runtime streams as runtime-client.ts opens them (logs, archive, exec, the
 * Server's statistics and its proxy's), each answered by the Server it names. Requests need the gateway key; a Server it does not hold answers 503.
 */
export async function startFakeGateway() {
    const servers = new Map<string, FakeServer>();
    const sockets = new WebSocketServer({ noServer: true });
    const server = http.createServer((request, response) => {
        void serveHttp(servers, request, response).catch((error: unknown) => {
            if (!response.headersSent) response.writeHead(500).end(String(error));
        });
    });
    server.on("upgrade", (request, socket, head) => {
        const route = routeOf(servers, request, "exec");
        if (typeof route === "number") {
            socket.end(`HTTP/1.1 ${route} Refused\r\n\r\n`);
            return;
        }
        sockets.handleUpgrade(request, socket, head, (ws) => serveExec(route.server, route.replica, ws, route.query));
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const { port } = server.address() as AddressInfo;
    return {
        url: `http://127.0.0.1:${port}`,
        servers,
        add(fake: FakeServer) {
            servers.set(fake.id, fake);
            return fake;
        },
        close: () =>
            new Promise<void>((resolve) => {
                for (const client of sockets.clients) client.terminate();
                server.closeAllConnections();
                server.close(() => resolve());
            }),
    };
}

/** The Server and Replica a request names, or the status that refuses it. */
function routeOf(servers: Map<string, FakeServer>, request: http.IncomingMessage, only?: string) {
    const key = gatewayKey();
    if (!key || request.headers.authorization !== `Bearer ${key}`) return 401;
    const url = new URL(request.url ?? "/", "http://gateway");
    const [, serverId = "", replica = "", stream = "work"] =
        WORK_PATH.exec(url.pathname) ?? STREAM_PATH.exec(url.pathname) ?? [];
    if (!serverId || (only && stream !== only)) return 404;
    const server = servers.get(serverId);
    if (!server?.reachable) return 503;
    return { server, replica, stream, query: url.searchParams };
}

async function serveHttp(
    servers: Map<string, FakeServer>,
    request: http.IncomingMessage,
    response: http.ServerResponse,
) {
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(chunk as Buffer);
    const body = Buffer.concat(chunks);
    const path = new URL(request.url ?? "/", "http://gateway").pathname;
    if (REGISTRY_PATH.test(path)) {
        await serveRegistry(servers, request, response, body);
        return;
    }
    const resolve = RESOLVE_PATH.exec(path);
    if (resolve) {
        serveResolve(servers, request, response, resolve[1] ?? "", body);
        return;
    }
    const stats = STATS_PATH.exec(path);
    if (stats) serveStats(servers, request, response, stats[1] ?? "", stats[2] === "proxy" ? "proxyStats" : "stats");
    else await serveServer(servers, request, response, body);
}

/** A request to one Server: its work, or a Replica's logs or files. */
async function serveServer(
    servers: Map<string, FakeServer>,
    request: http.IncomingMessage,
    response: http.ServerResponse,
    body: Buffer,
) {
    const route = routeOf(servers, request);
    if (typeof route === "number" || route.stream === "exec") {
        response.writeHead(typeof route === "number" ? route : 400).end();
        return;
    }
    const { server, replica, stream, query } = route;
    if (stream !== "work") {
        serveStream(server, replica, stream, query, response);
        return;
    }
    const item = agentWorkZodModel.parse(JSON.parse(body.toString("utf8")));
    await server.beforeTake?.(item);
    const answer = server.take(item);
    if (typeof answer === "number") response.writeHead(answer).end('{"error":"refused"}');
    else response.writeHead(202, { "content-type": "application/json" }).end(JSON.stringify(answer));
}

/** A Server's statistics or its proxy's, as JSON; 404 when the fake Agent answers none. */
function serveStats(
    servers: Map<string, FakeServer>,
    request: http.IncomingMessage,
    response: http.ServerResponse,
    serverId: string,
    stream: "stats" | "proxyStats",
) {
    const key = gatewayKey();
    if (!key || request.headers.authorization !== `Bearer ${key}`) {
        response.writeHead(401).end();
        return;
    }
    const server = servers.get(serverId);
    if (!server?.reachable) {
        response.writeHead(503).end();
        return;
    }
    const body = server.streams[stream]?.() ?? 404;
    if (typeof body === "number") response.writeHead(body).end();
    else response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(body));
}

/** An image's digest, as the Agent reads it with the credential sealed to it; 404 when the fake Agent reads none. */
function serveResolve(
    servers: Map<string, FakeServer>,
    request: http.IncomingMessage,
    response: http.ServerResponse,
    serverId: string,
    body: Buffer,
) {
    const key = gatewayKey();
    const server = servers.get(serverId);
    if (!key || request.headers.authorization !== `Bearer ${key}`) response.writeHead(401).end();
    else if (!server?.reachable) response.writeHead(503).end();
    else if (request.method !== "POST") response.writeHead(405).end();
    else {
        const { image, registry } = agentImageResolveZodModel.parse(JSON.parse(body.toString("utf8")));
        const credential = registry
            ? (JSON.parse(server.identity.open(Buffer.from(registry, "base64")).toString("utf8")) as {
                  host: string;
                  username: string;
                  password: string;
              })
            : null;
        const answer = server.streams.resolveImage?.(image, credential) ?? 404;
        if (typeof answer === "number") response.writeHead(answer).end();
        else response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(answer));
    }
}

/** A Replica's logs or files, as the Agent streams them. */
function serveStream(
    server: FakeServer,
    replica: string,
    stream: string,
    query: URLSearchParams,
    response: http.ServerResponse,
) {
    server.streamRequests.push({ stream: stream as FakeStreamRequest["stream"], replica, query });
    const body =
        stream === "logs"
            ? (server.streams.logs?.(replica, query) ?? 404)
            : (server.streams.archive?.(replica, query.get("path") ?? "") ?? 404);
    if (typeof body === "number") {
        response.writeHead(body).end();
    } else if (stream === "logs") {
        const lines = (body as AgentLogEntry[]).map((entry) => `${JSON.stringify(entry)}\n`).join("");
        response.writeHead(200, { "content-type": "application/x-ndjson" }).end(lines);
    } else {
        response.writeHead(200, { "content-type": "application/gzip" }).end(body);
    }
}

/** The registry route, with the gateway key; the gateway keeps `Authorization`, as the real one does. */
async function serveRegistry(
    servers: Map<string, FakeServer>,
    request: http.IncomingMessage,
    response: http.ServerResponse,
    body: Buffer,
) {
    const key = gatewayKey();
    if (!key || request.headers.authorization !== `Bearer ${key}`) {
        response.writeHead(401).end();
        return;
    }
    const url = new URL(request.url ?? "/", "http://gateway");
    const [, serverId = "", path = ""] = REGISTRY_PATH.exec(url.pathname) ?? [];
    const server = servers.get(serverId);
    if (!server?.reachable) {
        response.writeHead(503).end();
        return;
    }
    if (!server.registry) {
        response.writeHead(404).end('{"errors":[{"code":"UNAVAILABLE"}]}');
        return;
    }
    const headers = Object.fromEntries(
        Object.entries(request.headers).flatMap(([name, value]) =>
            name === "authorization" || typeof value !== "string" ? [] : [[name, value]],
        ),
    );
    const answer = await server.registry({
        method: request.method ?? "GET",
        path: `${path}${url.search}`,
        headers,
        body,
    });
    response.writeHead(answer.status, Object.fromEntries(answer.headers)).end(Buffer.from(await answer.arrayBuffer()));
}

function serveExec(server: FakeServer, replica: string, ws: WebSocket, query: URLSearchParams) {
    const frame = (channel: number, data: string) =>
        ws.send(Buffer.concat([Buffer.from([channel]), Buffer.from(data)]));
    ws.once("message", (raw: Buffer, binary: boolean) => {
        const parsed = agentExecRequestZodModel.safeParse(binary ? null : jsonOf(raw.toString("utf8")));
        if (!parsed.success) {
            ws.close(1011, "The first frame is not an exec request.");
            return;
        }
        const request = parsed.data;
        void (async () => {
            server.streamRequests.push({
                stream: "exec",
                replica,
                query: new URLSearchParams({ ...Object.fromEntries(query), environment: request.environment }),
            });
            const exit = (await server.streams.exec?.(replica, request, {
                stdout: (data) => frame(CHANNEL.stdout, data),
                stderr: (data) => frame(CHANNEL.stderr, data),
            })) ?? { code: -1, signal: null, oomKilled: false, error: "No exec is scripted for this Server." };
            frame(CHANNEL.exit, JSON.stringify(exit));
            ws.close(1000);
        })();
    });
}

function jsonOf(text: string): unknown {
    try {
        return JSON.parse(text);
    } catch {
        return null;
    }
}

/**
 * Starts a FakeAgent for `servers` Servers of one new Compute (or `computeId`): each enrolled through
 * the real enrollment, holding a session on the fake gateway whose hello names `capabilities` (every one unless
 * given); `join` adds one more. Needs FP_AGENT_GATEWAY_KEY, FP_PLATFORM_DOMAIN and BETTER_AUTH_SECRET set, and a Prisma test context.
 */
export async function startFakeAgent(
    options: { servers?: number; computeId?: string; capabilities?: readonly AgentCapability[] } = {},
) {
    const computeId = options.computeId ?? (await createTestOrganizationAndCompute("fake-agent")).compute.id;
    const gateway = await startFakeGateway();
    const servers: FakeServer[] = [];
    const join = async () => {
        const { serverId, identity } = await enrollTestServer(computeId, `fake-server-${servers.length + 1}`);
        await openTestSession(serverId, identity, gateway.url, options.capabilities ?? AGENT_CAPABILITIES);
        const { containerSubnet } = await dataAccess.client.computeNode.findUniqueOrThrow({
            where: { id: serverId },
            select: { containerSubnet: true },
        });
        const server = gateway.add(new FakeServer(serverId, identity, containerSubnet ?? undefined));
        servers.push(server);
        return server;
    };
    for (let index = 0; index < (options.servers ?? 1); index++) await join();
    return { computeId, gatewayUrl: gateway.url, servers, join, close: gateway.close };
}

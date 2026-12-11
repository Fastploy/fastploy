import { createInterface } from "node:readline";
import { Readable } from "node:stream";
import type { ReadableStream as NodeReadableStream } from "node:stream/web";
import type { Prisma } from "@prisma/client";
import { Agent } from "undici";
import WebSocket, { type RawData } from "ws";
import { agentProxyStatsZodModel } from "@/shared/agent-protocol/v1/proxy";
import {
    type AgentExecExit,
    type AgentImageResolve,
    type AgentLogEntry,
    agentExecExitZodModel,
    agentImageResolvedZodModel,
    agentLogEntryZodModel,
    agentRuntimeStatsZodModel,
} from "@/shared/agent-protocol/v1/runtime";
import { ApiNotFoundException, ServerOfflineException, ServiceException } from "@/shared/model/service.exception.model";
import dataAccess from "../adapters/db.client";
import { gatewayKey } from "../compute/gateway-key.utils";
import { privateGatewayUrl } from "../compute/gateway-url.utils";
import { SERVER_REACH, serverReach } from "../compute/server-connection.utils";

const CHANNEL = { stdin: 0, stdout: 1, stderr: 2, exit: 3, resize: 4, closeStdin: 5 } as const;

export type ReplicaTarget = { replicaId: string; appId: string; environmentId: string; serverId: string };
type TaskTarget = { taskId: string; environmentId: string; serverId: string };
type BuildTarget = { buildId: string; environmentId: string; serverId: string };
type VolumeTarget = { volumeHandle: string; serverId: string };
type LogTarget = ReplicaTarget | TaskTarget | BuildTarget;
type StreamTarget = LogTarget | VolumeTarget;

function containerPath(target: StreamTarget) {
    if ("volumeHandle" in target) return `volumes/${target.volumeHandle}`;
    if ("taskId" in target) return `tasks/${target.taskId}`;
    if ("buildId" in target) return `builds/${target.buildId}`;
    return `containers/${target.replicaId}`;
}

type LogQuery = { tail?: number; since?: string; previous?: boolean; follow?: boolean; signal?: AbortSignal };

type ExecOptions = {
    command: string[];
    tty?: boolean;
    stdin?: boolean;
    columns?: number;
    rows?: number;
    timeoutSeconds?: number;
};

type ContainerCommandResult = { stdout: string; stderr: string; exit: AgentExecExit; failed: boolean };

const MAX_ERROR_OUTPUT = 8_192;
/** How long past its timeout a command's stream may take to bring its exit. */
const EXIT_GRACE_MS = 10_000;

/** An App may print nothing for days, and TCP keep-alives find a gateway that went away. */
const followDispatcher = new Agent({ bodyTimeout: 0 });

export type RuntimeExec = {
    onOutput(listener: (data: Buffer, stream: "stdout" | "stderr") => void): void;
    write(data: string | Uint8Array): void;
    /** Grows while the process reads more slowly than it is written to. */
    unsentBytes(): number;
    resize(columns: number, rows: number): void;
    closeStdin(): void;
    close(): void;
    exited: Promise<AgentExecExit>;
};

/** As long as the trigger of `RemovedReplica` (prisma/schema.prisma) keeps a row. */
const REMOVED_KEPT_MS = 10 * 60_000;
const removedSince = () => new Date(Date.now() - REMOVED_KEPT_MS);

/** A database's connection pooler is not one of them. */
const LIVE: Prisma.ReplicaWhereInput = {
    role: "APP",
    desiredState: { not: "STOP" },
    phase: { notIn: ["LOST", "STOPPED"] },
};

/**
 * Domain code names a Replica; this resolves its Server and Environment from its row and never lets a caller name a
 * path of its own.
 */
class RuntimeClient {
    /** A Replica taken out in the last 10 minutes still names its Server, whose Agent keeps its log. */
    async target(replicaId: string, appId?: string): Promise<ReplicaTarget> {
        const replica =
            (await dataAccess.client.replica.findUnique({
                where: { id: replicaId },
                select: { id: true, appId: true, environmentId: true, serverId: true },
            })) ??
            (await dataAccess.client.removedReplica.findFirst({
                where: { id: replicaId, removedAt: { gt: removedSince() } },
            }));
        if (!replica || (appId && replica.appId !== appId)) throw new ApiNotFoundException("Replica not found.");
        return {
            replicaId: replica.id,
            appId: replica.appId,
            environmentId: replica.environmentId,
            serverId: replica.serverId,
        };
    }

    /** Each with whether its Server answers, as its phase is only what that Server last reported. */
    async liveReplicas(appId: string, now = new Date()) {
        const replicas = await dataAccess.client.replica.findMany({
            where: { appId, ...LIVE },
            orderBy: [{ createdAt: "asc" }, { id: "asc" }],
            select: {
                id: true,
                appId: true,
                environmentId: true,
                serverId: true,
                phase: true,
                ready: true,
                restarts: true,
                server: { select: SERVER_REACH },
            },
        });
        return replicas.map(({ server, ...replica }) => ({
            ...replica,
            replicaId: replica.id,
            serverReach: serverReach(server, now),
        }));
    }

    /**
     * The Replicas taken out in the last 10 minutes, then the live ones, oldest first: a follow of the App's logs
     * prints how each run ended, and never sees a Replica again once it left the list.
     */
    async loggedReplicas(appId: string): Promise<ReplicaTarget[]> {
        const [removed, live] = await Promise.all([
            dataAccess.client.removedReplica.findMany({
                where: { appId, removedAt: { gt: removedSince() } },
                orderBy: [{ removedAt: "asc" }, { id: "asc" }],
            }),
            this.liveReplicas(appId),
        ]);
        const liveIds = new Set(live.map(({ id }) => id));
        return [...removed.filter(({ id }) => !liveIds.has(id)), ...live].map(({ id, environmentId, serverId }) => ({
            replicaId: id,
            appId,
            environmentId,
            serverId,
        }));
    }

    async *logs(target: LogTarget, query: LogQuery = {}): AsyncGenerator<AgentLogEntry> {
        const search = new URLSearchParams({ environment: target.environmentId });
        if (query.tail !== undefined) search.set("tail", String(query.tail));
        if (query.since) search.set("since", query.since);
        if (query.previous) search.set("previous", "true");
        if (query.follow) search.set("follow", "true");
        const response = await this.fetch(target, `logs?${search}`, query.signal, query.follow);
        if (!response.body) return;
        const lines = createInterface({
            input: Readable.fromWeb(response.body as NodeReadableStream),
            crlfDelay: Number.POSITIVE_INFINITY,
        });
        try {
            for await (const line of lines) {
                const entry = agentLogEntryZodModel.safeParse(JSON.parse(line));
                if (entry.success) yield entry.data;
            }
        } finally {
            lines.close();
        }
    }

    async logText(target: LogTarget, query: Omit<LogQuery, "follow"> = {}) {
        let text = "";
        for await (const entry of this.logs(target, query)) text += formatLogEntry(entry);
        return text;
    }

    async archive(target: ReplicaTarget, path: string, signal?: AbortSignal) {
        const search = new URLSearchParams({ environment: target.environmentId, path });
        const response = await this.fetch(target, `archive?${search}`, signal);
        if (!response.body) throw new ServiceException("The Server sent no archive.");
        return response.body;
    }

    /** Read from a snapshot the Agent takes and deletes after, so no container needs to run. */
    async volumeArchive(target: VolumeTarget, signal?: AbortSignal) {
        const response = await this.fetch(target, "archive?path=%2F", signal);
        if (!response.body) throw new ServiceException("The Server sent no archive.");
        return response.body;
    }

    async returnedImage(target: VolumeTarget, signal?: AbortSignal) {
        const response = await this.fetch(target, "returned", signal);
        if (!response.body) throw new ServiceException("The Server sent no copy.");
        return { body: response.body, sha256: response.headers.get("x-fastploy-image-sha256") };
    }

    /**
     * `onData` is set before the open: a database that speaks first, as MySQL does, can send bytes with the Agent's
     * answer to the upgrade.
     */
    async forward(target: ReplicaTarget, port: number, onData: (data: Buffer) => void) {
        const search = new URLSearchParams({ environment: target.environmentId, port: String(port) });
        return this.connect(await this.url(target, `forward?${search}`), (data) => onData(data as Buffer));
    }

    async exec(target: ReplicaTarget, options: ExecOptions): Promise<RuntimeExec> {
        const socket = await this.connect(await this.url(target, "exec"));
        socket.send(
            JSON.stringify({
                environment: target.environmentId,
                command: options.command,
                tty: options.tty ?? false,
                stdin: options.stdin ?? false,
                columns: options.columns ?? 0,
                rows: options.rows ?? 0,
                timeoutSeconds: options.timeoutSeconds ?? null,
            }),
        );
        return execSession(socket);
    }

    /**
     * A stream that outlives `timeoutSeconds` by `EXIT_GRACE_MS`, as when the Server stops answering, is closed here.
     */
    async runInContainer(
        target: ReplicaTarget,
        command: string[],
        timeoutSeconds = 600,
    ): Promise<ContainerCommandResult> {
        const exec = await this.exec(target, { command, timeoutSeconds });
        let stdout = "";
        let stderr = "";
        exec.onOutput((data, stream) => {
            if (stream === "stdout") stdout += data.toString();
            else if (stderr.length < MAX_ERROR_OUTPUT) stderr = (stderr + data.toString()).slice(0, MAX_ERROR_OUTPUT);
        });
        const guard = setTimeout(() => exec.close(), timeoutSeconds * 1000 + EXIT_GRACE_MS);
        const exit = await exec.exited.finally(() => clearTimeout(guard));
        return { stdout, stderr, exit, failed: exit.code !== 0 || exit.error !== null };
    }

    async serverStats(serverId: string, signal?: AbortSignal) {
        return agentRuntimeStatsZodModel.parse(await this.read(serverId, "runtime/stats", signal));
    }

    async proxyStats(serverId: string, signal?: AbortSignal) {
        return agentProxyStatsZodModel.parse(await this.read(serverId, "proxy/stats", signal));
    }

    /** For a registry the control plane cannot reach, such as one on the customer's private network. */
    async resolveImage(serverId: string, request: AgentImageResolve, signal?: AbortSignal) {
        const base = await this.agentUrl(serverId, "The Server is not connected to Fastploy right now.");
        const response = await fetch(`${base}/v1/runtime/images/resolve`, {
            method: "POST",
            headers: { ...this.headers(), "content-type": "application/json" },
            body: JSON.stringify(request),
            redirect: "error",
            signal,
        });
        if (!response.ok) throw await streamRefused(response);
        return agentImageResolvedZodModel.parse(await response.json());
    }

    private async read(serverId: string, path: string, signal?: AbortSignal): Promise<unknown> {
        const base = await this.agentUrl(serverId, "The Server is not connected to Fastploy right now.");
        const response = await fetch(`${base}/v1/${path}`, { headers: this.headers(), redirect: "error", signal });
        if (!response.ok) throw await streamRefused(response);
        return response.json();
    }

    private async url(target: StreamTarget, stream: string) {
        const base = await this.agentUrl(
            target.serverId,
            "The Server of this Replica is not connected to Fastploy right now.",
        );
        return `${base}/v1/runtime/${containerPath(target)}/${stream}`;
    }

    private async agentUrl(serverId: string, notConnected: string) {
        const session = await dataAccess.client.agentSession.findFirst({
            where: { serverId, closedAt: null },
            orderBy: { connectedAt: "desc" },
            select: { gatewayUrl: true },
        });
        const base = session && privateGatewayUrl(session.gatewayUrl);
        if (!base) throw new ServerOfflineException(notConnected);
        return `${base}/server/${serverId}/agent`;
    }

    private headers() {
        const key = gatewayKey();
        if (!key) throw new ServiceException("Fastploy cannot reach Servers: FP_AGENT_GATEWAY_KEY is not set.");
        return { authorization: `Bearer ${key}` };
    }

    private async fetch(target: StreamTarget, stream: string, signal?: AbortSignal, follow = false) {
        const response = await fetch(await this.url(target, stream), {
            headers: this.headers(),
            redirect: "error",
            signal,
            ...(follow ? { dispatcher: followDispatcher } : {}),
        });
        if (!response.ok) throw await streamRefused(response);
        return response;
    }

    private connect(url: string, onMessage?: (data: RawData) => void) {
        const socket = new WebSocket(url.replace(/^http/, "ws"), { headers: this.headers(), followRedirects: false });
        if (onMessage) socket.on("message", onMessage);
        return new Promise<WebSocket>((resolve, reject) => {
            socket.once("open", () => resolve(socket));
            socket.once("unexpected-response", (_request, response) => {
                reject(refused(response.statusCode ?? 502));
                socket.terminate();
            });
            socket.once("error", (error) =>
                reject(new ServerOfflineException(`The Server could not be reached: ${error.message}`)),
            );
        });
    }
}

export function formatLogEntry(entry: AgentLogEntry) {
    return `${entry.time} ${entry.log}\n`;
}

async function streamRefused(response: Response) {
    const detail = (await response.text().catch(() => "")).trim();
    return detail && response.status < 500 ? new ServiceException(detail) : refused(response.status);
}

function refused(status: number) {
    return [502, 503, 504].includes(status)
        ? new ServerOfflineException(refusal(status))
        : new ServiceException(refusal(status));
}

function refusal(status: number) {
    if (status === 404) return "The Server does not hold this Replica.";
    if (status === 409) return "The Replica is not running.";
    if (status === 429) return "The Server is serving as many of these streams as it can; try again in a moment.";
    if (status === 502 || status === 503 || status === 504)
        return "The Server of this Replica cannot be reached right now.";
    return `The Server refused the stream (${status}).`;
}

function execSession(socket: WebSocket): RuntimeExec {
    const listeners: ((data: Buffer, stream: "stdout" | "stderr") => void)[] = [];
    const send = (channel: number, data: Uint8Array = new Uint8Array()) => {
        if (socket.readyState === WebSocket.OPEN) socket.send(Buffer.concat([Buffer.from([channel]), data]));
    };
    const exited = new Promise<AgentExecExit>((resolve) => {
        let exit: AgentExecExit | undefined;
        socket.on("message", (raw: Buffer, binary: boolean) => {
            if (!binary || raw.length === 0) return;
            const [channel] = raw;
            const data = raw.subarray(1);
            if (channel === CHANNEL.stdout || channel === CHANNEL.stderr)
                for (const listener of listeners) listener(data, channel === CHANNEL.stdout ? "stdout" : "stderr");
            if (channel === CHANNEL.exit) exit = agentExecExitZodModel.parse(JSON.parse(data.toString()));
        });
        socket.once("close", () =>
            resolve(exit ?? { code: -1, signal: null, oomKilled: false, error: "The stream ended without an exit." }),
        );
        socket.once("error", () =>
            resolve(exit ?? { code: -1, signal: null, oomKilled: false, error: "The stream broke." }),
        );
    });
    return {
        onOutput: (listener) => listeners.push(listener),
        write: (data) => send(CHANNEL.stdin, typeof data === "string" ? Buffer.from(data) : data),
        unsentBytes: () => socket.bufferedAmount,
        resize: (columns, rows) => send(CHANNEL.resize, Buffer.from(JSON.stringify({ columns, rows }))),
        closeStdin: () => send(CHANNEL.closeStdin),
        close: () => socket.close(),
        exited,
    };
}

const runtimeClient = new RuntimeClient();
export default runtimeClient;

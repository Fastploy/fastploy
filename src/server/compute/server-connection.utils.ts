import type { Prisma } from "@prisma/client";
import type { ServerReach } from "@/shared/model/replica-info.model";

/** Three heartbeats missed (one every 15 seconds), when the runtime counts it lost. */
export const SERVER_QUIET_MS = 45_000;

export function serverConnected(server: { sessionOpen: boolean; heartbeatAt?: Date | null }, now: Date): boolean {
    if (server.sessionOpen) return true;
    return !!server.heartbeatAt && now.getTime() - server.heartbeatAt.getTime() <= SERVER_QUIET_MS;
}

/** Without a session or any contact this long, a Server is offline: it opens a "Server offline" Alert. */
export const SERVER_OFFLINE_AFTER_MS = 5 * 60_000;

/**
 * Right after the control plane starts every Server looks quiet, as Agents reconnect only once it is back, so none is
 * offline before this process has run as long as the limit.
 */
export function offlineJudged(): boolean {
    return process.uptime() * 1000 >= SERVER_OFFLINE_AFTER_MS;
}

/** Its Agent's heartbeat or its lifecycle Agent's last poll, whichever is later. */
export function serverOffline(
    server: { sessionOpen: boolean; heartbeatAt?: Date | null; lastSeenAt: Date | null },
    now: Date,
): boolean {
    if (server.sessionOpen || !offlineJudged()) return false;
    const contacts = [server.heartbeatAt, server.lastSeenAt].flatMap((at) => (at ? [at.getTime()] : []));
    return contacts.length === 0 || now.getTime() - Math.max(...contacts) > SERVER_OFFLINE_AFTER_MS;
}

/** Statuses of a Server whose removal stopped or that was taken offline. */
const LEAVING_OR_OFFLINE = ["ERROR", "DECOMMISSIONING", "OFFLINE"];
/** Not yet a member, or already gone. */
const NEVER_FORGOTTEN = ["ENROLLING", "CLEANED"];

/** What `serverForgettable` reads from a ComputeNode. */
export const SERVER_FORGET_FACTS = {
    status: true,
    lostAt: true,
    lastSeenAt: true,
    agentSessions: { where: { closedAt: null }, select: { id: true }, take: 1 },
    eventCursor: { select: { heartbeatAt: true } },
} satisfies Prisma.ComputeNodeSelect;

type ForgetFacts = Prisma.ComputeNodeGetPayload<{ select: typeof SERVER_FORGET_FACTS }>;

const offline = (server: ForgetFacts, now: Date) =>
    serverOffline(
        {
            sessionOpen: server.agentSessions.length > 0,
            heartbeatAt: server.eventCursor?.heartbeatAt,
            lastSeenAt: server.lastSeenAt,
        },
        now,
    );

/** Every active Server of a Compute of several offline at once: an outage of Fastploy's side, not a lost Server. */
export function computeOutage(servers: readonly ForgetFacts[], now: Date): boolean {
    const active = servers.filter(({ status }) => status === "ACTIVE");
    return active.length > 1 && active.every((server) => offline(server, now));
}

/**
 * A Server may be forgotten once its removal stopped, or, outside an outage (`computeOutage`), once the failure
 * detector declared it lost or it is offline. A single Server is never declared lost (`isMassSuspicion`), so offline is
 * what lets a Compute's last Server go.
 */
export function serverForgettable(server: ForgetFacts, now: Date, outage: boolean): boolean {
    if (NEVER_FORGOTTEN.includes(server.status)) return false;
    if (LEAVING_OR_OFFLINE.includes(server.status)) return true;
    if (outage) return false;
    return !!server.lostAt || offline(server, now);
}

/** What `serverReach` reads from a ComputeNode. */
export const SERVER_REACH = {
    lostAt: true,
    agentSessions: { where: { closedAt: null }, select: { id: true }, take: 1 },
    eventCursor: { select: { heartbeatAt: true } },
} satisfies Prisma.ComputeNodeSelect;

/** A Server declared lost stays lost until it is back, even while its session is open again (`hasReturned`). */
export function serverReach(
    server: Prisma.ComputeNodeGetPayload<{ select: typeof SERVER_REACH }>,
    now: Date,
): ServerReach {
    if (server.lostAt) return "LOST";
    const sessionOpen = server.agentSessions.length > 0;
    return serverConnected({ sessionOpen, heartbeatAt: server.eventCursor?.heartbeatAt }, now)
        ? "CONNECTED"
        : "UNREACHABLE";
}

/** A Compute without an active Server keeps the status it has. */
export function computeStatusFrom(current: string, connected: boolean[]): string {
    if (connected.length === 0) return current;
    return connected.some(Boolean) ? "READY" : "UNREACHABLE";
}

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

/** Its Agent's heartbeat or its lifecycle Agent's last poll, whichever is later. */
export function serverOffline(
    server: { sessionOpen: boolean; heartbeatAt?: Date | null; lastSeenAt: Date | null },
    now: Date,
): boolean {
    if (server.sessionOpen) return false;
    const contacts = [server.heartbeatAt, server.lastSeenAt].flatMap((at) => (at ? [at.getTime()] : []));
    return contacts.length === 0 || now.getTime() - Math.max(...contacts) > SERVER_OFFLINE_AFTER_MS;
}

/** Statuses of a Server whose removal stopped or that was taken offline. */
const LEAVING_OR_OFFLINE = ["ERROR", "DECOMMISSIONING", "OFFLINE"];

/** What `serverForgettable` reads from a ComputeNode. */
export const SERVER_FORGET_FACTS = {
    status: true,
    lostAt: true,
    lastSeenAt: true,
    agentSessions: { where: { closedAt: null }, select: { id: true }, take: 1 },
    eventCursor: { select: { heartbeatAt: true } },
} satisfies Prisma.ComputeNodeSelect;

/**
 * A Server may be forgotten once its removal stopped, the failure detector declared it lost, or it is offline. A
 * single Server is never declared lost (`isMassSuspicion`), so offline is what lets a Compute's last Server go.
 */
export function serverForgettable(
    server: Prisma.ComputeNodeGetPayload<{ select: typeof SERVER_FORGET_FACTS }>,
    now: Date,
): boolean {
    if (LEAVING_OR_OFFLINE.includes(server.status) || server.lostAt) return true;
    const sessionOpen = server.agentSessions.length > 0;
    return serverOffline(
        { sessionOpen, heartbeatAt: server.eventCursor?.heartbeatAt, lastSeenAt: server.lastSeenAt },
        now,
    );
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

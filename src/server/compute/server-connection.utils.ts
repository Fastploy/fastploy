import type { Prisma } from "@prisma/client";
import type { ServerReach } from "@/shared/model/replica-info.model";

/** Three heartbeats missed (one every 15 seconds), when the runtime counts it lost. */
export const SERVER_QUIET_MS = 45_000;

export function serverConnected(server: { sessionOpen: boolean; heartbeatAt?: Date | null }, now: Date): boolean {
    if (server.sessionOpen) return true;
    return !!server.heartbeatAt && now.getTime() - server.heartbeatAt.getTime() <= SERVER_QUIET_MS;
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

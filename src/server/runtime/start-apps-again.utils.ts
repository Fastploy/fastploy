import dataAccess from "../adapters/db.client";
import { redeployAsLastRan } from "../deployments/redeploy-as-last-ran.utils";

/**
 * Those someone stopped stay stopped. Only the Volume's Server can run them, so they wait for its Agent, and for
 * the end of a removal that a failed move stops, rather than fail: the caller tries again on each of the worker's ticks until this is true.
 */
export async function startAppsAgain(serverId: string, appIds: string[], label: string, since: Date) {
    const server = await dataAccess.client.computeNode.findUnique({
        where: { id: serverId },
        select: {
            status: true,
            lostAt: true,
            agentSessions: { where: { closedAt: null }, select: { id: true }, take: 1 },
        },
    });
    // As placement counts a Server.
    if (server?.status !== "ACTIVE" || server.lostAt || server.agentSessions.length === 0) return false;
    const running = await dataAccess.client.app.findMany({
        where: { id: { in: appIds }, desiredState: { not: "STOPPED" } },
        select: { id: true },
    });
    return redeployAsLastRan(
        running.map(({ id }) => id),
        label,
        since,
    );
}

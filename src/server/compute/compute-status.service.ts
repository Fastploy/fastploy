import dataAccess from "../adapters/db.client";
import { liveChanges } from "../utils/live-changes.utils";
import { computeStatusFrom, serverConnected } from "./server-connection.utils";

const CONNECTION = {
    agentSessions: { where: { closedAt: null }, select: { id: true }, take: 1 },
    eventCursor: { select: { heartbeatAt: true } },
} as const;

/**
 * A Compute still being set up keeps Connecting until its first Server is installed, and one being decommissioned keeps
 * that status.
 */
class ComputeStatusService {
    async refresh(computeId?: string, now = new Date()): Promise<void> {
        const computes = await dataAccess.client.compute.findMany({
            where: { generation: 2, status: { in: ["READY", "UNREACHABLE"] }, ...(computeId ? { id: computeId } : {}) },
            select: { id: true, status: true, nodes: { where: { status: "ACTIVE" }, select: CONNECTION } },
        });
        for (const compute of computes) {
            const connected = compute.nodes.map((server) =>
                serverConnected(
                    { sessionOpen: server.agentSessions.length > 0, heartbeatAt: server.eventCursor?.heartbeatAt },
                    now,
                ),
            );
            const status = computeStatusFrom(compute.status, connected);
            if (status === compute.status) continue;
            // Only from the status read: a decommission started meanwhile keeps its own.
            const { count } = await dataAccess.client.compute.updateMany({
                where: { id: compute.id, status: compute.status },
                data: { status },
            });
            if (count > 0) liveChanges.publish({ topic: "compute", id: compute.id });
        }
    }
}

const computeStatusService = new ComputeStatusService();
export default computeStatusService;

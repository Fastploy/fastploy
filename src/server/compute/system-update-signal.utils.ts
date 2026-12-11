import dataAccess from "../adapters/db.client";
import { systemUpdateSignal } from "../signals/system-update.signal";

/** The steps of a restart that wait for what the Server reports, besides the result of a work item. */
const FOLLOWS_REPORTS = ["RESTARTING", "CHECKING", "SETTLING"];

/** Rather than at the worker's next pass. */
export function signalSystemUpdate(computeId: string) {
    void systemUpdateSignal.publish({ computeId });
}

/** A restarted Server's new boot, its heartbeat or the Apps it runs again may be what its restart waits for. */
export async function signalRestartOf(serverId: string) {
    try {
        const step = await dataAccess.client.systemUpdateStep.findFirst({
            where: { nodeId: serverId, state: { in: FOLLOWS_REPORTS }, run: { state: "RUNNING" } },
            select: { run: { select: { computeId: true } } },
        });
        if (step) signalSystemUpdate(step.run.computeId);
    } catch (error) {
        // The report is stored all the same, and the worker's next pass reads it.
        console.warn(`[SystemUpdates] Server ${serverId}'s report did not move its restart on.`, error);
    }
}

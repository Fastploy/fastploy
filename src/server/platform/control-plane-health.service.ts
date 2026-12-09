import * as z from "zod";
import dataAccess from "../adapters/db.client";
import { withDeadline } from "../utils/deadline.utils";
import { gatewayDown, STALE_HEARTBEAT_MS } from "./worker-heartbeat.utils";

const CHECK_TIMEOUT_MS = 10_000;

const schedulesZodModel = z.object({ overdue: z.array(z.string()) });

/** From the worker's heartbeat alone: the API never reads the worker's memory. */
class ControlPlaneHealthService {
    /** Short codes safe to show anyone. */
    async problems(now = new Date()): Promise<string[]> {
        try {
            return await withDeadline(this.read(now), CHECK_TIMEOUT_MS, "The database did not answer.");
        } catch (error) {
            console.error("[Health] The database check failed.", error);
            return ["database"];
        }
    }

    private async read(now: Date): Promise<string[]> {
        const heartbeat = await dataAccess.client.workerHeartbeat.findFirst({ orderBy: { beatAt: "desc" } });
        const problems: string[] = [];
        if (!heartbeat || now.getTime() - heartbeat.beatAt.getTime() > STALE_HEARTBEAT_MS) problems.push("heartbeat");
        const overdue = schedulesZodModel.safeParse(heartbeat?.schedules).data?.overdue ?? [];
        if (overdue.length > 0) problems.push("jobs");
        if (gatewayDown(heartbeat?.gatewayUnreachableSince, now)) problems.push("gateway");
        return problems;
    }
}

const controlPlaneHealthService = new ControlPlaneHealthService();
export default controlPlaneHealthService;

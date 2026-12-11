import computeDecommissionService from "@/server/compute/compute-decommission.service";
import scheduleService from "./schedule.service";

class NodeCleanupReconcilerService {
    configure() {
        scheduleService.scheduleJob("node-cleanup-reconciler", "*/15 * * * * *", () => this.reconcile(), 5 * 60_000);
    }

    async reconcile() {
        await computeDecommissionService
            .advanceDrains()
            .catch((error) => console.error("Drains of Servers being removed did not advance:", error));
        await computeDecommissionService
            .deliverWaiting()
            .catch((error) => console.error("Cleanups of Servers were not sent:", error));
        await computeDecommissionService
            .reconcileCompletedTasks()
            .catch((error) => console.error("Completed Server cleanup reconciliation failed:", error));
    }
}

const nodeCleanupReconcilerService = new NodeCleanupReconcilerService();
export default nodeCleanupReconcilerService;

import { create } from "zustand";
import type { FilePlan } from "@/shared/model/fastploy-plan.model";
import type { FileStackWorkspaceModel } from "@/shared/model/file-stack.model";

/** The services removed from the file that someone chose on the Plan tab to delete with that plan. */
export const useOrphanDeletes = create<{ planId?: string; names: string[] }>(() => ({ names: [] }));

/** The removed services the header's Deploy Stack deletes with `planId`: only what was chosen for that plan. */
export function orphansToDelete(planId: string) {
    const chosen = useOrphanDeletes.getState();
    return chosen.planId === planId ? chosen.names : [];
}

const ACTIVE_LIFECYCLE_STATUSES = ["DEPLOYING", "STARTING", "STOPPING", "RESTARTING", "DELETING"];
const ACTIVE_DEPLOYMENT_STATUSES = ["PENDING", "DEPLOYING"];

/** True while a lifecycle action or deployment is in flight. */
export function isStackBusy(
    stack: Pick<FileStackWorkspaceModel, "lifecycleStatus"> & {
        deployments: Array<Pick<FileStackWorkspaceModel["deployments"][number], "status">>;
    },
): boolean {
    return (
        stack.deployments.some(({ status }) => ACTIVE_DEPLOYMENT_STATUSES.includes(status)) ||
        ACTIVE_LIFECYCLE_STATUSES.includes(stack.lifecycleStatus)
    );
}

/** A plan someone can apply: valid and with nothing blocked. Missing secrets still apply, without deploying. */
export function canApply(plan?: Pick<FilePlan, "status" | "services">) {
    return plan?.status === "READY" && !plan.services.some(({ action }) => action === "blocked");
}

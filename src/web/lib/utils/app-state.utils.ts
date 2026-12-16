import type { AppLiveStatusModel } from "@/shared/model/app-live-status.model";
import type { DeploymentStatus } from "@/shared/model/deployment-info.model";

/**
 * How the Overview and the Projects group an App's live state. "checking" has not loaded yet; "unknown" loaded and its Servers
 * could not be reached or were lost.
 */
export type AppState = "running" | "busy" | "failed" | "stopped" | "unknown" | "checking";

const STATE_OF: Partial<Record<DeploymentStatus, AppState>> = {
    DEPLOYED: "running",
    BUILDING: "busy",
    DEPLOYING: "busy",
    PENDING: "busy",
    // Stopping is not a deploy: the design draws it as the stop it ends in.
    SHUTTING_DOWN: "stopped",
    ERROR: "failed",
    SHUTDOWN: "stopped",
};

export function appState(status: DeploymentStatus | undefined): AppState {
    if (!status) return "checking";
    return STATE_OF[status] ?? "unknown";
}

/**
 * An App's cell as the design draws it: its live state, and "attn" for one that runs while its newest deploy failed,
 * which still serves its previous version.
 */
export type CellState = "running" | "attn" | "deploying" | "failed" | "stopped" | "unknown" | "checking";

const CELL_STATE: Record<AppState, CellState> = {
    running: "running",
    busy: "deploying",
    failed: "failed",
    stopped: "stopped",
    unknown: "unknown",
    checking: "checking",
};

export function cellState(state: AppState, lastDeployFailed: boolean): CellState {
    return state === "running" && lastDeployFailed ? "attn" : CELL_STATE[state];
}

/**
 * An App's cell from its live status alone: a failed deploy whose App still has a ready Replica serves its previous
 * version, so it asks for a look instead of reading as down.
 */
export function liveCellState(status: AppLiveStatusModel | undefined): CellState {
    const serving = (status?.readyReplicas ?? 0) > 0;
    if (status?.deploymentStatus === "ERROR" && serving) return "attn";
    return cellState(appState(status?.deploymentStatus), false);
}

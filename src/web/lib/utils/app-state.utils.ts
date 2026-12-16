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
 * An App's state from its live status: a failed deploy whose App still has a ready Replica serves its previous
 * version, so the App is running and only its last deploy failed. The Overview and the Projects both read it, so the
 * same App looks the same on both.
 */
export function liveAppState(
    status: DeploymentStatus | undefined,
    serving: boolean,
): { state: AppState; lastDeployFailed: boolean } {
    if (status === "ERROR" && serving) return { state: "running", lastDeployFailed: true };
    return { state: appState(status), lastDeployFailed: false };
}

/** Whether an App has a ready Replica, from its live status. */
export const isServing = (status: Pick<AppLiveStatusModel, "readyReplicas"> | undefined) =>
    (status?.readyReplicas ?? 0) > 0;

/** An App's cell from its live status and whether it serves, still serving when its last deploy failed (see liveAppState). */
export function liveCellState(status: DeploymentStatus | undefined, serving: boolean): CellState {
    const { state, lastDeployFailed } = liveAppState(status, serving);
    return cellState(state, lastDeployFailed);
}

/** Cells on one line before the last counts the rest: ten on a wide screen, six on a phone. */
const WIDE_CELLS = 10;
const PHONE_CELLS = 6;

/**
 * How a line of App cells fits (an Environment's on the Overview, a Project's on its card): how many render, from which one a phone hides them, and the count the
 * last cell shows on each (0 for none). Both counts render and CSS shows one, so the line never measures itself.
 */
export function cellLayout(count: number, wide: number = WIDE_CELLS, narrow: number = PHONE_CELLS) {
    const wideMore = count > wide ? count - (wide - 1) : 0;
    const phoneMore = count > narrow ? count - (narrow - 1) : 0;
    return {
        rendered: wideMore ? wide - 1 : count,
        phoneFrom: phoneMore ? narrow - 1 : count,
        wideMore,
        phoneMore,
    };
}

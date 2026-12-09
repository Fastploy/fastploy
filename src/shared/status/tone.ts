/**
 * `warning` means "needs your attention", never "working on it". The registry beside this file gives each object's
 * statuses their words; a status it does not list falls back to this tone.
 */
export type StatusTone = "success" | "warning" | "destructive" | "info" | "neutral";

const SUCCESS = new Set([
    "DEPLOYED",
    "READY",
    "RUNNING",
    "SUCCEEDED",
    "SUCCESS",
    "ACTIVE",
    "CONNECTED",
    "HEALTHY",
    "COMPLETED",
    "CONFIGURED",
    "APPLIED",
]);

/** A status that means something failed. Nothing in it may read as success anywhere. */
export const FAILING_STATUSES: ReadonlySet<string> = new Set([
    "ERROR",
    "FAILED",
    "FAILURE",
    "DENIED",
    "INVALID",
    "UNREACHABLE",
    "CRASHED",
    "MISSING",
]);

const IN_PROGRESS = new Set([
    "PENDING",
    "BUILDING",
    "DEPLOYING",
    "STARTING",
    "STOPPING",
    "RESTARTING",
    "DELETING",
    "SHUTTING_DOWN",
    "DECOMMISSIONING",
    "SYNCING",
    "CONNECTING",
    "PREPARING",
]);

/** Reachable but degraded, or waiting on the user. */
const WARNING = new Set(["DEGRADED", "PARTIAL", "STALE", "PAUSED", "SUSPENDED"]);

export function statusTone(status?: string | null): StatusTone {
    if (!status) return "neutral";
    const key = status.toUpperCase();
    if (SUCCESS.has(key)) return "success";
    if (FAILING_STATUSES.has(key)) return "destructive";
    if (IN_PROGRESS.has(key)) return "info";
    if (WARNING.has(key)) return "warning";
    return "neutral";
}

export function isInProgress(status?: string | null): boolean {
    return status ? IN_PROGRESS.has(status.toUpperCase()) : false;
}

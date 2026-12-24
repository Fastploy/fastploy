const DAY_MS = 24 * 60 * 60 * 1000;
/** How many of an App's latest Deployments keep their log, however old. */
export const KEPT_LOG_DEPLOYMENTS = 30;
const KEPT_LOG_MS = 30 * DAY_MS;
/** Its log is still written. */
const OPEN_STATUSES = new Set(["PENDING", "BUILDING", "DEPLOYING"]);

export const LOG_NOT_KEPT = "This Deployment's log is no longer kept.";

export type LogRetentionFacts = {
    /** The App's Deployments after it, counted up to KEPT_LOG_DEPLOYMENTS. */
    newer: number;
    createdAt: Date;
    status: string;
    /** It keeps its settings: Roll back offers it, or the App runs it (`pruneRuntimeRecords`). */
    rollbackable: boolean;
};

/** Each App's logs on the control plane's disk would otherwise grow with every Deployment. */
export function isLogKept(facts: LogRetentionFacts, now: Date) {
    return (
        facts.newer < KEPT_LOG_DEPLOYMENTS ||
        now.getTime() - facts.createdAt.getTime() < KEPT_LOG_MS ||
        OPEN_STATUSES.has(facts.status) ||
        facts.rollbackable
    );
}

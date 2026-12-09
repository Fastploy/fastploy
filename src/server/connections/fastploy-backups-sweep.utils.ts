import { DELETED_BACKUPS_KEPT_MS } from "../backups/backup-policy.utils";

const UUID = "[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}";
const RUN_OBJECT = new RegExp(`^organizations/([A-Za-z0-9_-]+)/backup-policies/(${UUID})/runs/(${UUID})/`);
const FINISHED_WITHOUT_BACKUP = new Set(["FAILED", "CANCELLED"]);

export type RunObject = {
    key: string;
    organizationId: string;
    policyId: string;
    runId: string;
    lastModified: Date;
};

export type SweepState = {
    organizations: Set<string>;
    policies: Map<string, { deletedAt: Date | null }>;
    runs: Map<string, { status: string; artifactDeleted: boolean }>;
};

/** Nothing for a key Fastploy Backups does not write. */
export function parseRunObject(key: string, lastModified: Date): RunObject | undefined {
    const match = RUN_OBJECT.exec(key);
    if (!match) return undefined;
    const [, organizationId, policyId, runId] = match;
    return { key, organizationId, policyId, runId, lastModified };
}

/**
 * An Organization this control plane does not know is left alone, as is a run of a live schedule it does not know, such
 * as after restoring a control-plane backup older than the run.
 */
export function isSweepable(object: RunObject, state: SweepState, now: Date): boolean {
    if (!state.organizations.has(object.organizationId)) return false;
    const aWeekBefore = (moment: Date) => now.getTime() - moment.getTime() > DELETED_BACKUPS_KEPT_MS;
    const policy = state.policies.get(object.policyId);
    if (!policy) return aWeekBefore(object.lastModified);
    if (policy.deletedAt) return aWeekBefore(policy.deletedAt);
    const run = state.runs.get(object.runId);
    return Boolean(run && (FINISHED_WITHOUT_BACKUP.has(run.status) || run.artifactDeleted));
}

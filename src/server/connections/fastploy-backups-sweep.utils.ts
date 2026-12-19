/** How long the objects of a schedule or Compute this control plane does not know stay after their last write. */
const UNKNOWN_OBJECTS_KEPT_MS = 7 * 24 * 3600 * 1000;

const UUID = "[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}";
const RUN_OBJECT = new RegExp(`^organizations/([A-Za-z0-9_-]+)/backup-policies/(${UUID})/runs/(?:(${UUID})|wal)/`);
const REGISTRY_OBJECT = new RegExp(`^organizations/([A-Za-z0-9_-]+)/computes/(${UUID})/registry/`);
const FINISHED_WITHOUT_BACKUP = new Set(["FAILED", "CANCELLED"]);

/** A Backup's object, or with no run a WAL file of a Continuous PostgreSQL schedule. */
export type RunObject = {
    key: string;
    organizationId: string;
    policyId: string;
    runId?: string;
    lastModified: Date;
};

/** An image a Compute's registry keeps in Fastploy Backups' bucket. */
export type RegistryObject = { key: string; organizationId: string; computeId: string; lastModified: Date };

export type SweepState = {
    organizations: Set<string>;
    computes: Set<string>;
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

export function parseRegistryObject(key: string, lastModified: Date): RegistryObject | undefined {
    const match = REGISTRY_OBJECT.exec(key);
    if (!match) return undefined;
    const [, organizationId, computeId] = match;
    return { key, organizationId, computeId, lastModified };
}

const longUnwritten = (lastModified: Date, now: Date) =>
    now.getTime() - lastModified.getTime() > UNKNOWN_OBJECTS_KEPT_MS;

/** A deleted Compute's registry, as a schedule the database does not know. */
export function isRegistrySweepable(object: RegistryObject, state: SweepState, now: Date): boolean {
    return (
        state.organizations.has(object.organizationId) &&
        !state.computes.has(object.computeId) &&
        longUnwritten(object.lastModified, now)
    );
}

/**
 * A deleted schedule's objects go at once. An Organization this control plane does not know is left alone, as is a run
 * of a live schedule it does not know, such as after restoring a control-plane backup older than the run, and a live
 * schedule's WAL, which its Backups' retention prunes.
 */
export function isSweepable(object: RunObject, state: SweepState, now: Date): boolean {
    if (!state.organizations.has(object.organizationId)) return false;
    const policy = state.policies.get(object.policyId);
    if (!policy) return longUnwritten(object.lastModified, now);
    if (policy.deletedAt) return true;
    const run = object.runId ? state.runs.get(object.runId) : undefined;
    return Boolean(run && (FINISHED_WITHOUT_BACKUP.has(run.status) || run.artifactDeleted));
}

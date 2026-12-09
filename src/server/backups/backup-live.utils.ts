import dataAccess from "../adapters/db.client";
import { liveChanges } from "../utils/live-changes.utils";

/** Never throws, since a page that misses a change still reads it on its next refresh. */
async function publishRun(kind: "backup" | "restore", id: string) {
    const run =
        kind === "backup"
            ? await dataAccess.client.backupRun.findUnique({
                  where: { id },
                  select: { organizationId: true, policy: { select: { appId: true } } },
              })
            : await dataAccess.client.restoreRun.findUnique({
                  where: { id },
                  select: { organizationId: true, targetAppId: true },
              });
    if (!run) return;
    const appId = "policy" in run ? run.policy.appId : run.targetAppId;
    liveChanges.publish({ topic: "backup", id, organizationId: run.organizationId, ...(appId ? { appId } : {}) });
}

export function backupRunChanged(id: string) {
    void publishRun("backup", id).catch((error) => console.warn(`[Live changes] Backup run ${id}:`, error));
}

export function restoreRunChanged(id: string) {
    void publishRun("restore", id).catch((error) => console.warn(`[Live changes] Restore run ${id}:`, error));
}

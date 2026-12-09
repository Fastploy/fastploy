import type { backupsContracts } from "@/shared/contracts/app/backups";
import { type Decide, passIf, resource } from "./expectations";
import type { Fixture, OrganizationIds } from "./matrix.utils";

export const inHandler: Record<string, Decide> = {
    // A finished test restore: refused with 400 once access to Backups is checked.
    cancelVerification: (c) => passIf(c.backups),
    // A schedule of App A, changed with write access to the App and no access to Backups.
    deleteBackupPolicy: (c) => resource(c, "app", "write"),
    runBackupPolicy: (c) => resource(c, "app", "write"),
};

export function backupsFixtures(ids: OrganizationIds) {
    const recoveryPoint = { params: { recoveryPointId: ids.recoveryPointId } };
    const restore = { params: { restoreRunId: ids.restoreId } };
    const policy = { params: { appId: ids.appId, policyId: ids.policyId } };
    return {
        listBackups: {},
        restoreDatabaseBackup: { ...recoveryPoint, body: { targetAppId: ids.appId } },
        restoreVolumeBackup: { ...recoveryPoint, body: { volumeId: "volume-1" } },
        rollbackRestore: restore,
        cancelRestore: restore,
        verifyBackup: recoveryPoint,
        cancelBackupRun: { params: { backupRunId: ids.backupId } },
        cancelVerification: { params: { verificationId: ids.verificationId } },
        exportRecoveryPackage: { params: { policyId: ids.policyId } },
        saveBackupPolicy: {
            params: { appId: ids.appId },
            body: {
                appId: ids.appId,
                storageConnectionId: crypto.randomUUID(),
                name: "Nightly",
                kind: "DATABASE_LOGICAL",
                schedule: "0 2 * * *",
                retentionCount: 7,
            },
        },
        deleteBackupPolicy: policy,
        runBackupPolicy: policy,
    } satisfies Record<keyof typeof backupsContracts, Fixture>;
}

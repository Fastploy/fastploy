import { useState } from "react";
import { backupsContracts as contracts } from "@/shared/contracts/app/backups";
import { stackFilesContracts } from "@/shared/contracts/app/stack-files";
import type { BackupPolicyRow } from "@/shared/model/backup-policy-row.model";
import { useApiMutation } from "@/web/lib/api/use-api";
import { useConfirmDialog } from "@/web/lib/states/zustand.states";
import { Toast } from "@/web/lib/utils/toast.utils";
import { SAVED_VOLUME_KEPT } from "./backup-view.utils";

export type PhysicalRestoreMode = "RECOVERY_POINT" | "LATEST" | "POINT_IN_TIME";
export type PhysicalRestoreTarget = { policy: BackupPolicyRow; artifactId: string; latestBlockedReason?: string };
export type DatabaseRestoreTarget = { policy: BackupPolicyRow; artifactId: string };
/** Where a restore into a new database adds it, and the name it gets. */
export type NewDatabase = { environmentId: string; name: string };

type RestorableBackup = { id: string; latestBlockedReason?: string };

const cancellations = {
    backup: { noun: "Backup", stopped: "Backup stopped" },
    restore: { noun: "restore", stopped: "Restore stopped" },
    verification: { noun: "test restore", stopped: "Test restore stopped" },
};
type CancellableOperation = keyof typeof cancellations;

/** Resolves true once the call succeeded, so `Toast.fromMutation`'s undefined means only a problem. */
const succeeded = (call: Promise<unknown>) => call.then(() => true as const);

/** Every change the Backups page makes, each showing its own problem as a toast. */
function useBackupMutations() {
    const caller = { problems: "caller" } as const;
    return {
        restoreDatabase: useApiMutation(contracts.restoreDatabaseBackup, caller),
        restoreIntoNew: useApiMutation(contracts.restoreBackupIntoNewDatabase, caller),
        restoreVolume: useApiMutation(contracts.restoreVolumeBackup, caller),
        rollback: useApiMutation(contracts.rollbackRestore, caller),
        verify: useApiMutation(contracts.verifyBackup, caller),
        cancelBackup: useApiMutation(contracts.cancelBackupRun, caller),
        cancelRestore: useApiMutation(contracts.cancelRestore, caller),
        cancelVerification: useApiMutation(contracts.cancelVerification, caller),
        deletePolicy: useApiMutation(contracts.deleteBackupPolicy, caller),
        runPolicy: useApiMutation(contracts.runBackupPolicy, caller),
        exportPackage: useApiMutation(contracts.exportRecoveryPackage, caller),
    };
}

/**
 * Everything a person can do to a Backup schedule or one of its Backups. Each action asks first when
 * it replaces or stops something, and only one runs at a time.
 */
export function useBackupActions() {
    const fileOverride = useApiMutation(stackFilesContracts.overrideFileFields, { problems: "caller" });
    const openConfirmDialog = useConfirmDialog((state) => state.openConfirmDialog);
    const mutations = useBackupMutations();
    const [busy, setBusy] = useState(false);
    const [physicalRestore, setPhysicalRestore] = useState<PhysicalRestoreTarget>();
    const [databaseRestore, setDatabaseRestore] = useState<DatabaseRestoreTarget>();

    const guarded = async <T>(run: () => Promise<T>) => {
        setBusy(true);
        try {
            return await run();
        } finally {
            setBusy(false);
        }
    };

    const restorePhysical = (target: PhysicalRestoreTarget, mode: PhysicalRestoreMode, targetTime?: string) =>
        guarded(async () => {
            const done = await Toast.fromMutation(
                () =>
                    succeeded(
                        mutations.restoreDatabase.mutateAsync({
                            params: { recoveryPointId: target.artifactId },
                            body: { targetAppId: target.policy.appId ?? "", mode, targetTime },
                        }),
                    ),
                "Restore started",
                "Starting restore…",
            );
            if (done) setPhysicalRestore(undefined);
        });

    const restoreInto = (target: DatabaseRestoreTarget, appId: string) =>
        guarded(async () => {
            const done = await Toast.fromMutation(
                () =>
                    succeeded(
                        mutations.restoreDatabase.mutateAsync({
                            params: { recoveryPointId: target.artifactId },
                            body: { targetAppId: appId },
                        }),
                    ),
                "Restore started",
                "Starting restore…",
            );
            if (done) setDatabaseRestore(undefined);
            return Boolean(done);
        });

    const restoreIntoNew = (target: DatabaseRestoreTarget, database: NewDatabase) =>
        guarded(async () => {
            const done = await Toast.fromMutation(
                () =>
                    mutations.restoreIntoNew.mutateAsync({
                        params: { recoveryPointId: target.artifactId },
                        body: { environmentId: database.environmentId, name: database.name },
                    }),
                ({ name }) => `Added ${name}: the Backup restores into it once it runs`,
                "Adding the database…",
            );
            if (done) setDatabaseRestore(undefined);
            return Boolean(done);
        });

    const restoreVolume = async (policy: BackupPolicyRow, artifactId: string, volumeId: string) => {
        const confirmed = await openConfirmDialog({
            title: "Restore this Volume?",
            description: `This replaces the Volume's data in ${policy.appName}. The App stops, Fastploy saves the Volume as it is now, and the App starts on the Backup's data. Undo restore brings back everything the App wrote until it stopped, ${SAVED_VOLUME_KEPT}.`,
            okButton: "Restore Volume",
            destructive: true,
        });
        if (!confirmed) return;
        await guarded(() =>
            Toast.fromMutation(
                () =>
                    mutations.restoreVolume.mutateAsync({
                        params: { recoveryPointId: artifactId },
                        body: { volumeId },
                    }),
                "Restore started",
                "Starting restore…",
            ),
        );
    };

    /** A logical Backup restores into a database the person picks; the others only into their own. */
    const restore = async (policy: BackupPolicyRow, { id: artifactId, latestBlockedReason }: RestorableBackup) => {
        if (policy.kind === "DATABASE_LOGICAL") setDatabaseRestore({ policy, artifactId });
        else if (policy.kind === "POSTGRES_PHYSICAL" && policy.appId)
            setPhysicalRestore({ policy, artifactId, latestBlockedReason });
        else if (policy.volumeId) await restoreVolume(policy, artifactId, policy.volumeId);
    };

    const verify = (artifactId: string) =>
        guarded(() =>
            Toast.fromMutation(
                () => mutations.verify.mutateAsync({ params: { recoveryPointId: artifactId } }),
                "Test restore started",
                "Starting test restore…",
            ),
        );

    const stop = (operation: CancellableOperation, id: string) => {
        if (operation === "backup") return mutations.cancelBackup.mutateAsync({ params: { backupRunId: id } });
        if (operation === "restore") return mutations.cancelRestore.mutateAsync({ params: { restoreRunId: id } });
        return mutations.cancelVerification.mutateAsync({ params: { verificationId: id } });
    };

    const cancel = async (operation: CancellableOperation, id: string, description = "Finished Backups are kept.") => {
        const { noun, stopped } = cancellations[operation];
        const confirmed = await openConfirmDialog({
            title: `Stop this ${noun}?`,
            description,
            okButton: `Stop ${noun}`,
        });
        if (confirmed) await guarded(() => Toast.fromMutation(() => stop(operation, id), stopped, "Stopping…"));
    };

    const rollback = async (restoreId: string) => {
        const confirmed = await openConfirmDialog({
            title: "Undo this restore?",
            description: "The data saved before it comes back.",
            okButton: "Undo restore",
        });
        if (confirmed)
            await guarded(() =>
                Toast.fromMutation(
                    () => mutations.rollback.mutateAsync({ params: { restoreRunId: restoreId } }),
                    "Undoing the restore",
                    "Undoing…",
                ),
            );
    };

    /**
     * A schedule fastploy.yaml sets is deleted as a temporary override, like any setting the file sets: the
     * file's next apply creates it again, which the dialog says along with how to stop it for good.
     */
    const deleteSchedule = async (policy: BackupPolicyRow) => {
        const confirmed = await openConfirmDialog({
            title: `Delete ${policy.name}?`,
            description: policy.fileStack
                ? `No new Backups will run, and its Backups are deleted. fastploy.yaml in Stack ${policy.fileStack} sets this schedule, so its next apply creates it again; set backup: false in the file to stop it for good.`
                : "No new Backups will run, and its Backups are deleted. This can't be undone.",
            okButton: "Delete schedule",
            destructive: true,
        });
        if (!confirmed) return;
        await guarded(() =>
            Toast.fromMutation(
                async () => {
                    if (policy.fileStack && policy.appId) {
                        await fileOverride.mutateAsync({
                            params: { appId: policy.appId },
                            body: { fields: ["backupPolicy"] },
                        });
                    }
                    await mutations.deletePolicy.mutateAsync({
                        params: { appId: policy.appId ?? "", policyId: policy.id },
                    });
                },
                "Backup schedule deleted",
                "Deleting schedule…",
            ),
        );
    };

    const backUpNow = (policy: BackupPolicyRow) =>
        guarded(() =>
            Toast.fromMutation(
                () => mutations.runPolicy.mutateAsync({ params: { appId: policy.appId ?? "", policyId: policy.id } }),
                "Backup started",
                "Starting Backup…",
            ),
        );

    const exportRecoveryPackage = async (policy: BackupPolicyRow) => {
        const confirmed = await openConfirmDialog({
            title: "Download recovery package?",
            description: "It holds the key to these Backups, so you can restore them without Fastploy. Keep it safe.",
            okButton: "Download",
        });
        if (!confirmed) return;
        const result = await Toast.fromMutation(
            () => mutations.exportPackage.mutateAsync({ params: { policyId: policy.id } }),
            "Recovery package ready",
            "Preparing package…",
        );
        if (result) downloadJson(result.recoveryPackage, `fastploy-recovery-${policy.id}.json`);
    };

    return {
        busy,
        physicalRestore,
        closePhysicalRestore: () => setPhysicalRestore(undefined),
        restorePhysical,
        databaseRestore,
        closeDatabaseRestore: () => setDatabaseRestore(undefined),
        restoreInto,
        restoreIntoNew,
        restore,
        verify,
        cancel,
        rollback,
        backUpNow,
        deleteSchedule,
        exportRecoveryPackage,
    };
}

export type BackupActions = ReturnType<typeof useBackupActions>;

function downloadJson(content: string, fileName: string) {
    const url = URL.createObjectURL(new Blob([content], { type: "application/json" }));
    const anchor = document.createElement("a");
    anchor.href = url;
    anchor.download = fileName;
    anchor.click();
    URL.revokeObjectURL(url);
}

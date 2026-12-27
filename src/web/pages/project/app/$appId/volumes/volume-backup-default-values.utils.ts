import type { AppVolume, BackupPolicy } from "@prisma/client";
import type { z } from "zod";
import type { StorageChoice } from "@/shared/contracts/app/backups";
import {
    type backupPolicyEditModel,
    DEFAULT_VOLUME_TEST_RESTORE_SCHEDULE,
    walUploadModel,
} from "@/shared/model/backup-policy-edit.model";

export function getVolumeBackupDefaultValues({
    appId,
    databaseApp,
    storageConnections,
    backupPolicy,
    volumes,
}: {
    appId: string;
    databaseApp: boolean;
    storageConnections: StorageChoice[];
    backupPolicy?: Omit<BackupPolicy, "encryptedRecoveryKey" | "walGeneration" | "walGenerationAt" | "byDefault">;
    volumes: AppVolume[];
}): z.input<typeof backupPolicyEditModel> {
    const policy: Partial<
        Omit<BackupPolicy, "encryptedRecoveryKey" | "walGeneration" | "walGenerationAt" | "byDefault">
    > = backupPolicy ?? {};
    const defaultKind = databaseApp ? "DATABASE_LOGICAL" : "VOLUME";
    return {
        id: policy.id,
        appId,
        name: policy.name ?? (databaseApp ? "Nightly database" : "Nightly volume"),
        kind: policy.kind === "DATABASE_LOGICAL" || policy.kind === "POSTGRES_PHYSICAL" ? policy.kind : defaultKind,
        volumeId: policy.volumeId ?? onlyId(volumes),
        storageConnectionId:
            policy.storageConnectionId ??
            (databaseApp ? storageConnections.find(({ managed }) => managed)?.id : undefined) ??
            onlyId(storageConnections.filter(({ managed }) => databaseApp || !managed)) ??
            "",
        schedule: policy.schedule ?? "0 2 * * *",
        enabled: policy.enabled ?? true,
        maxAttempts: policy.maxAttempts ?? 3,
        walUpload: walUploadModel.catch("EVERY_MINUTE").parse(policy.walUpload),
        ...getTestRestoreDefaults(policy, databaseApp),
        ...getRetentionDefaults(policy),
    };
}

/** A database's Backups are tested after each one, a Volume's every week, unless the schedule says otherwise. */
function getTestRestoreDefaults(
    policy: Partial<BackupPolicy>,
    databaseApp: boolean,
): Pick<z.input<typeof backupPolicyEditModel>, "verificationMode" | "verificationSchedule"> {
    if (policy.verificationMode === "MANUAL" || policy.verificationMode === "AFTER_BACKUP")
        return { verificationMode: policy.verificationMode, verificationSchedule: undefined };
    if (policy.verificationMode === "SCHEDULED" || !databaseApp)
        return {
            verificationMode: "SCHEDULED",
            verificationSchedule: policy.verificationSchedule ?? DEFAULT_VOLUME_TEST_RESTORE_SCHEDULE,
        };
    return { verificationMode: "AFTER_BACKUP", verificationSchedule: undefined };
}

function getRetentionDefaults(
    policy: Partial<BackupPolicy>,
): Pick<
    z.input<typeof backupPolicyEditModel>,
    | "retentionMode"
    | "retentionCount"
    | "retentionDays"
    | "keepHourly"
    | "keepDaily"
    | "keepWeekly"
    | "keepMonthly"
    | "keepYearly"
> {
    return {
        retentionMode:
            policy.retentionMode === "TIME" || policy.retentionMode === "GFS" ? policy.retentionMode : "COUNT",
        retentionCount: policy.retentionCount ?? 14,
        retentionDays: policy.retentionDays ?? undefined,
        keepHourly: policy.keepHourly ?? undefined,
        keepDaily: policy.keepDaily ?? undefined,
        keepWeekly: policy.keepWeekly ?? undefined,
        keepMonthly: policy.keepMonthly ?? undefined,
        keepYearly: policy.keepYearly ?? undefined,
    };
}

function onlyId(values: Array<{ id: string }>): string | undefined {
    return values.length === 1 ? values[0].id : undefined;
}

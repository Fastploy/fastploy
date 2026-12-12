import * as z from "zod";
import { defineContract } from "@/shared/api/contract";
import { keys } from "@/shared/api/keys";
import { AppExtendedZodModel } from "@/shared/model/app-extended.model";
import { backupPolicyEditModel } from "@/shared/model/backup-policy-edit.model";
import { backupPolicyRowZodModel } from "@/shared/model/backup-policy-row.model";

/** Never the connection's keys. */
const storageChoiceZodModel = z.object({ id: z.string(), name: z.string(), managed: z.boolean() });
export type StorageChoice = z.infer<typeof storageChoiceZodModel>;
/** An Environment a person may add a database to, which a restore into a new database offers. */
const environmentChoiceZodModel = z.object({
    id: z.string(),
    name: z.string(),
    projectId: z.string(),
    projectName: z.string(),
});
export type EnvironmentChoice = z.infer<typeof environmentChoiceZodModel>;

const backupsKey = () => ["app", "backups"] as const;
const policiesOfApp = ({ params }: { params?: Record<string, unknown> }) => [
    keys.prefix({ surface: "app", path: "/apps/:appId" }, { appId: params?.appId }),
    backupsKey(),
];
const recoveryPointParams = z.object({ recoveryPointId: z.string() });
const restoreParams = z.object({ restoreRunId: z.string() });
const policyParams = z.object({ appId: z.string(), policyId: z.string() });
/** Copying a Backup's data elsewhere, or using its Server for a test, takes more than seeing that it exists. */
const recoveryPointWrite = {
    kind: "resource",
    resource: "recoveryPoint",
    param: "recoveryPointId",
    level: "write",
} as const;
const restoreWrite = { kind: "resource", resource: "restoreRun", param: "restoreRunId", level: "write" } as const;
/** A schedule of an App needs write access to the App, not access to Backups, as on its Storage tab. */
const policyOfApp = {
    kind: "inHandler",
    reason: "The schedule must belong to the App the path names, and changing it takes write access to that App.",
} as const;
const sum = (input: { params?: Record<string, string> }, name: string) => input.params?.[name] ?? "";

export const backupsContracts = {
    listBackups: defineContract({
        surface: "app",
        method: "GET",
        path: "/backups",
        summary:
            "The Organization's backup schedules with their recent Backups, the Apps a person may back up, the storage offered, and the Environments a person may add a restored database to",
        response: z.object({
            rows: z.array(backupPolicyRowZodModel),
            apps: z.array(AppExtendedZodModel),
            storageConnections: z.array(storageChoiceZodModel),
            environments: z.array(environmentChoiceZodModel),
        }),
        access: { kind: "backups" },
    }),
    restoreDatabaseBackup: defineContract({
        surface: "app",
        method: "POST",
        path: "/backups/:recoveryPointId/restore",
        summary: "Replace a database's data with a Backup; the data it replaces is saved first, which undoes it",
        params: recoveryPointParams,
        body: z.object({
            targetAppId: z.string(),
            mode: z.enum(["RECOVERY_POINT", "LATEST", "POINT_IN_TIME"]).default("RECOVERY_POINT"),
            targetTime: z.string().optional(),
        }),
        response: z.undefined(),
        // Write access to the App it was taken from; the App it replaces needs it too, checked in the handler.
        access: recoveryPointWrite,
        destructive: true,
        invalidates: () => [backupsKey()],
        activity: {
            action: "backup.restore",
            target: (input) => ({
                type: "app",
                id: (input.body as { targetAppId?: string } | undefined)?.targetAppId ?? "",
            }),
            summary: (input) => `Restored the Backup ${sum(input, "recoveryPointId")}`,
        },
    }),
    restoreBackupIntoNewDatabase: defineContract({
        surface: "app",
        method: "POST",
        path: "/backups/:recoveryPointId/restore-new",
        summary:
            "Add a database of the Backup's type to an Environment, deploy it and restore the Backup into it; no other database changes",
        params: recoveryPointParams,
        body: z.object({ environmentId: z.string().min(1), name: z.string().trim().max(63).optional() }),
        response: z.object({ appId: z.string(), name: z.string(), restoreRunId: z.string() }),
        // Reading the Backup takes what restoring it anywhere takes; adding the database is checked in the handler.
        access: recoveryPointWrite,
        invalidates: () => [backupsKey()],
    }),
    restoreVolumeBackup: defineContract({
        surface: "app",
        method: "POST",
        path: "/backups/volume/:recoveryPointId/restore",
        summary: "Replace a Volume's data with a Backup and restart its App",
        params: recoveryPointParams,
        body: z.object({ volumeId: z.string() }),
        response: z.undefined(),
        access: recoveryPointWrite,
        destructive: true,
        invalidates: () => [backupsKey()],
        activity: {
            action: "backup.volume_restore",
            target: (input) => ({
                type: "volume",
                id: (input.body as { volumeId?: string } | undefined)?.volumeId ?? "",
            }),
            summary: (input) => `Restored the Volume Backup ${sum(input, "recoveryPointId")}`,
        },
    }),
    rollbackRestore: defineContract({
        surface: "app",
        method: "POST",
        path: "/restores/:restoreRunId/rollback",
        summary: "Undo a restore: the data saved before it comes back",
        params: restoreParams,
        response: z.undefined(),
        access: restoreWrite,
        destructive: true,
        invalidates: () => [backupsKey()],
        activity: {
            action: "backup.restore.rollback",
            target: (input) => ({ type: "restoreRun", id: sum(input, "restoreRunId") }),
            summary: (input) => `Undid the restore ${sum(input, "restoreRunId")}`,
        },
    }),
    cancelRestore: defineContract({
        surface: "app",
        method: "POST",
        path: "/restores/:restoreRunId/cancel",
        summary: "Stop a running restore",
        params: restoreParams,
        response: z.undefined(),
        access: restoreWrite,
        destructive: true,
        invalidates: () => [backupsKey()],
        activity: {
            action: "backup.restore.cancel",
            target: (input) => ({ type: "restoreRun", id: sum(input, "restoreRunId") }),
            summary: (input) => `Stopped the restore ${sum(input, "restoreRunId")}`,
        },
    }),
    verifyBackup: defineContract({
        surface: "app",
        method: "POST",
        path: "/backups/:recoveryPointId/verify",
        summary: "Test-restore a database Backup into a scratch database",
        params: recoveryPointParams,
        response: z.undefined(),
        access: recoveryPointWrite,
        invalidates: () => [backupsKey()],
    }),
    cancelBackupRun: defineContract({
        surface: "app",
        method: "POST",
        path: "/backup-runs/:backupRunId/cancel",
        summary: "Stop a running Backup; finished Backups are kept",
        params: z.object({ backupRunId: z.string() }),
        response: z.undefined(),
        access: { kind: "resource", resource: "backupRun", param: "backupRunId", level: "write" },
        destructive: true,
        invalidates: () => [backupsKey()],
        activity: {
            action: "backup.cancel",
            target: (input) => ({ type: "backupRun", id: sum(input, "backupRunId") }),
            summary: (input) => `Stopped the Backup ${sum(input, "backupRunId")}`,
        },
    }),
    cancelVerification: defineContract({
        surface: "app",
        method: "POST",
        path: "/verifications/:verificationId/cancel",
        summary: "Stop a running test restore",
        params: z.object({ verificationId: z.string() }),
        response: z.undefined(),
        access: { kind: "resource", resource: "backupVerification", param: "verificationId", level: "write" },
        destructive: true,
        invalidates: () => [backupsKey()],
        activity: {
            action: "backup.verification.cancel",
            target: (input) => ({ type: "backupVerification", id: sum(input, "verificationId") }),
            summary: (input) => `Stopped the test restore ${sum(input, "verificationId")}`,
        },
    }),
    exportRecoveryPackage: defineContract({
        surface: "app",
        method: "POST",
        path: "/backup-policies/:policyId/recovery-package",
        // A POST: the package holds the key to the schedule's Backups, so no cache may keep it.
        summary: "The schedule's recovery package, with the key that restores its Backups without Fastploy",
        params: z.object({ policyId: z.string() }),
        response: z.object({ recoveryPackage: z.string() }),
        // The key opens all the data the schedule ever saved, so it takes what changing the App's secrets takes.
        access: { kind: "resource", resource: "backupPolicy", param: "policyId", level: "write" },
    }),
    saveBackupPolicy: defineContract({
        surface: "app",
        method: "POST",
        path: "/apps/:appId/backup-policies",
        summary: "Add a backup schedule to an App, or change one when the body names it",
        params: z.object({ appId: z.string() }),
        body: backupPolicyEditModel,
        response: z.object({ policyId: z.string() }),
        access: { kind: "resource", resource: "app", param: "appId", level: "write" },
        invalidates: policiesOfApp,
    }),
    deleteBackupPolicy: defineContract({
        surface: "app",
        method: "DELETE",
        path: "/apps/:appId/backup-policies/:policyId",
        summary: "Delete a backup schedule; its Backups stay restorable for 7 days",
        params: policyParams,
        response: z.undefined(),
        access: policyOfApp,
        destructive: true,
        invalidates: policiesOfApp,
        activity: {
            action: "backupPolicy.delete",
            target: (input) => ({ type: "backupPolicy", id: sum(input, "policyId"), appId: sum(input, "appId") }),
            summary: (input) => `Deleted the backup schedule ${sum(input, "policyId")}`,
        },
    }),
    runBackupPolicy: defineContract({
        surface: "app",
        method: "POST",
        path: "/apps/:appId/backup-policies/:policyId/run",
        summary: "Back up now, on a schedule",
        params: policyParams,
        response: z.undefined(),
        access: policyOfApp,
        invalidates: policiesOfApp,
    }),
};

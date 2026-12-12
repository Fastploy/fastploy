import * as z from "zod";
import { defineContract, POLLED_RATE_LIMIT } from "@/shared/api/contract";
import { appBackupsApiZodModel, backupApiZodModel, restoreApiZodModel } from "@/shared/model/backup-api.model";
import { serverLossZodModel } from "@/shared/model/server-loss.model";

const appParams = z.object({ appId: z.string() });

/** Backups need access to Backups as well as to the App, which one requirement cannot say yet. */
const backupsAnd = (appAccess: string) =>
    ({ kind: "inHandler", reason: `Access to Backups, and ${appAccess} access to the App.` }) as const;

export const backupContracts = {
    listBackups: defineContract({
        surface: "v1",
        method: "GET",
        path: "/apps/:appId/backups",
        summary: "List an app's backup schedules and latest Backups",
        params: appParams,
        response: appBackupsApiZodModel,
        access: backupsAnd("read"),
    }),
    startBackup: defineContract({
        surface: "v1",
        method: "POST",
        path: "/apps/:appId/backups",
        summary: "Back up a database now, on its schedule",
        params: appParams,
        response: z.object({ backupId: z.string() }),
        access: backupsAnd("deploy"),
    }),
    getBackup: defineContract({
        surface: "v1",
        method: "GET",
        path: "/apps/:appId/backups/:backupId",
        summary: "Get one Backup of an app",
        params: z.object({ appId: z.string(), backupId: z.string().uuid() }),
        response: backupApiZodModel,
        access: backupsAnd("read"),
        rateLimit: POLLED_RATE_LIMIT,
    }),
    restoreBackup: defineContract({
        surface: "v1",
        method: "POST",
        path: "/apps/:appId/backups/:backupId/restore",
        summary:
            "Replace a database's data with one of its Backups. Fastploy backs up the data it replaces first, and that Backup undoes the Restore.",
        params: z.object({ appId: z.string(), backupId: z.string().uuid() }),
        body: z.object({
            to: z
                .union([z.literal("latest"), z.string().datetime({ offset: true })])
                .optional()
                .describe(
                    "For a Continuous PostgreSQL Backup: latest, the latest data its WAL holds, or a time after the Backup (RFC 3339) to restore to; the Backup as it was without it",
                ),
        }),
        response: z.object({ restoreId: z.string() }),
        // Replacing data is destructive, so it takes a full-access key, like changing an App's settings.
        access: backupsAnd("write"),
    }),
    restoreBackupIntoNewDatabase: defineContract({
        surface: "v1",
        method: "POST",
        path: "/apps/:appId/backups/:backupId/restore-new",
        summary:
            "Restore one of a database's Backups into a database Fastploy adds and deploys for it, of the same type; the database backed up does not change. The Restore starts once the new database runs.",
        params: z.object({ appId: z.string(), backupId: z.string().uuid() }),
        body: z.object({
            name: z
                .string()
                .trim()
                .min(1)
                .max(63)
                .optional()
                .describe("The new database's name; the database's own with -restored when left out"),
            environmentId: z
                .string()
                .min(1)
                .optional()
                .describe("The Environment to add it to; the database's own when left out"),
        }),
        response: z.object({
            restoreId: z.string(),
            appId: z.string().describe("The new database, whose Restore GET /apps/:appId/restores/:restoreId follows"),
            name: z.string(),
        }),
        // Copying the data elsewhere takes what restoring it does, and adding the database what adding an App does.
        access: {
            kind: "inHandler",
            reason: "Access to Backups and write access to the App, and the right to add Apps to the Environment.",
        },
    }),
    getServerLoss: defineContract({
        surface: "v1",
        method: "GET",
        path: "/apps/:appId/server-loss",
        summary:
            "What restoring an app whose Server was lost on another Server would do: each Volume's Backup and its time, the writes it cannot bring back, the Servers that could take it, and the restore under way or last ended",
        params: appParams,
        response: serverLossZodModel,
        access: backupsAnd("read"),
        rateLimit: POLLED_RATE_LIMIT,
    }),
    restoreOnAnotherServer: defineContract({
        surface: "v1",
        method: "POST",
        path: "/apps/:appId/server-loss/restore",
        summary:
            "Restore an app whose Server was lost on another Server of its Compute, from its latest Backups, with every app its Volumes go with. Writes after the Backups are not brought back; the copies on the lost Server are kept apart, never merged.",
        params: appParams,
        body: z.object({
            serverId: z
                .string()
                .min(1)
                .optional()
                .describe("The Server to restore on; the one with the most room when left out"),
        }),
        response: z.object({ recoveryId: z.string() }),
        access: backupsAnd("write"),
    }),
    getRestore: defineContract({
        surface: "v1",
        method: "GET",
        path: "/apps/:appId/restores/:restoreId",
        summary: "Get one Restore of a database",
        params: z.object({ appId: z.string(), restoreId: z.string().uuid() }),
        response: restoreApiZodModel,
        access: backupsAnd("read"),
        rateLimit: POLLED_RATE_LIMIT,
    }),
};

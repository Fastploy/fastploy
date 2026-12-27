import * as z from "zod";

export type BackupDatabaseEngine = "POSTGRESQL" | "MYSQL" | "MARIADB" | "MONGODB" | "CLICKHOUSE";

/** The engine a Backup records, by the App types Fastploy backs up. Redis holds a cache or data an App can rebuild. */
export const BACKUP_ENGINE_BY_APP_TYPE: Readonly<Record<string, BackupDatabaseEngine>> = {
    POSTGRES: "POSTGRESQL",
    MYSQL: "MYSQL",
    MARIADB: "MARIADB",
    MONGODB: "MONGODB",
    CLICKHOUSE: "CLICKHOUSE",
};

export const DATABASE_BACKUP_APP_TYPES: readonly string[] = Object.keys(BACKUP_ENGINE_BY_APP_TYPE);

/** When a Volume's Backups are tested unless someone chose otherwise: every Sunday at 04:30 UTC, after the daily Backup. */
export const DEFAULT_VOLUME_TEST_RESTORE_SCHEDULE = "30 4 * * 0";

const backupPolicyKindModel = z.enum(["DATABASE_LOGICAL", "POSTGRES_PHYSICAL", "VOLUME"]);
/** How often continuous backups copy a database's changes, in seconds. */
export const WAL_UPLOAD_SECONDS = { EVERY_MINUTE: 60, EVERY_5_SECONDS: 5 };
export const walUploadModel = z.enum(["EVERY_MINUTE", "EVERY_5_SECONDS"]);
const backupRetentionModeModel = z.enum(["COUNT", "TIME", "GFS"]);

export const backupPolicyEditModel = z
    .object({
        id: z.string().uuid().optional(),
        appId: z.string().min(1),
        volumeId: z.string().min(1).optional(),
        storageConnectionId: z.string().uuid(),
        name: z.string().trim().min(2).max(80),
        kind: backupPolicyKindModel,
        schedule: z.string().trim().min(1).max(120),
        enabled: z.boolean().default(true),
        maxAttempts: z.number().int().min(1).max(10).optional(),
        /** Only of a Continuous PostgreSQL schedule; one saved without it keeps what it has. */
        walUpload: walUploadModel.optional(),
        verificationMode: z.enum(["MANUAL", "AFTER_BACKUP", "SCHEDULED"]).optional(),
        verificationSchedule: z.string().trim().max(120).optional(),
        retentionMode: backupRetentionModeModel.default("COUNT"),
        retentionCount: z.number().int().min(1).max(10_000).optional(),
        retentionDays: z.number().int().min(1).max(3_650).optional(),
        keepHourly: z.number().int().min(0).max(8_760).optional(),
        keepDaily: z.number().int().min(0).max(3_650).optional(),
        keepWeekly: z.number().int().min(0).max(520).optional(),
        keepMonthly: z.number().int().min(0).max(120).optional(),
        keepYearly: z.number().int().min(0).max(20).optional(),
    })
    .superRefine((value, context) => {
        if (value.kind === "VOLUME" && !value.volumeId) {
            context.addIssue({ code: "custom", path: ["volumeId"], message: "Select a Volume." });
        }
        if (value.retentionMode === "COUNT" && !value.retentionCount) {
            context.addIssue({ code: "custom", path: ["retentionCount"], message: "Set how many Backups to keep." });
        }
        if (value.retentionMode === "TIME" && !value.retentionDays) {
            context.addIssue({
                code: "custom",
                path: ["retentionDays"],
                message: "Set how many days to keep Backups.",
            });
        }
        if (
            value.retentionMode === "GFS" &&
            ![value.keepHourly, value.keepDaily, value.keepWeekly, value.keepMonthly, value.keepYearly].some(
                (count) => (count ?? 0) > 0,
            )
        ) {
            context.addIssue({ code: "custom", path: ["keepDaily"], message: "Keep at least one GFS tier." });
        }
        if (value.verificationMode === "SCHEDULED" && !value.verificationSchedule) {
            context.addIssue({
                code: "custom",
                path: ["verificationSchedule"],
                message: "Set a test restore schedule.",
            });
        }
    });

export type BackupPolicyEditModel = z.infer<typeof backupPolicyEditModel>;

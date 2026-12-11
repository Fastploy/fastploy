import * as z from "zod";
import { isStorableTime } from "@/shared/utils/storable-time.utils";

const timestamp = z.coerce.date().refine(isStorableTime, "The year is not one Fastploy keeps.");

export const backupRunResultModel = z.object({
    version: z.literal(1),
    action: z.enum(["BACKUP", "RESTORE", "VERIFY", "PHYSICAL_BACKUP", "PHYSICAL_RESTORE", "WAL_STREAM"]),
    status: z.literal("COMPLETED"),
    runId: z.string().min(1),
    artifactId: z.string().uuid(),
    objectKey: z.string().optional(),
    metadataObjectKey: z.string().optional(),
    storedBytes: z.number().int().nonnegative().optional(),
    rawBytes: z.number().int().nonnegative().optional(),
    durationMs: z.number().int().nonnegative(),
    restoreVerified: z.boolean().optional(),
    /** The size of what was restored, or of what a Backup was taken of. */
    restoredSizeBytes: z.number().int().nonnegative().optional(),
    /** What a Volume Backup's files take beyond the Volume they came from. */
    excessBytes: z.number().int().nonnegative().optional(),
    tableCount: z.number().int().nonnegative().optional(),
    /** The files a Volume Backup holds, each checked against its manifest. */
    fileCount: z.number().int().nonnegative().optional(),
    schemaCount: z.number().int().nonnegative().optional(),
    /** PostgreSQL: the extensions the backed-up database had, or the restored one has, by SQL name. */
    extensions: z.array(z.string().min(1).max(63)).max(256).optional(),
    sha256: z
        .string()
        .regex(/^[a-f0-9]{64}$/)
        .optional(),
    objectCount: z.number().int().positive().optional(),
    manifestObjectKey: z.string().min(1).optional(),
    timelineId: z.string().regex(/^\d+$/).optional(),
    walStart: z
        .string()
        .regex(/^[0-9A-F]+\/[0-9A-F]+$/)
        .optional(),
    walEnd: z
        .string()
        .regex(/^[0-9A-F]+\/[0-9A-F]+$/)
        .optional(),
    /** A Continuous PostgreSQL restore: where recovery stopped, and the time of the last transaction it replayed. */
    recoveredLsn: z
        .string()
        .regex(/^[0-9A-F]+\/[0-9A-F]+$/)
        .optional(),
    recoveredAt: timestamp.optional(),
    /** The time until which the restored database holds every commit. */
    completeUntil: timestamp.optional(),
    /** A restore to the latest data that read where the database stopped, which it replayed to. */
    stoppedLsn: z
        .string()
        .regex(/^[0-9A-F]+\/[0-9A-F]+$/)
        .optional(),
    completedAt: timestamp,
});

export const backupRunFailureModel = z.object({
    version: z.literal(1),
    status: z.literal("FAILED"),
    errorCode: z.string().min(1).max(80),
    /** A restore that failed after it emptied the database it writes. */
    databaseEmptied: z.boolean().default(false),
    /** How much larger the database's Volume has to be for the restore to run again. */
    shortBytes: z.number().int().positive().optional(),
});

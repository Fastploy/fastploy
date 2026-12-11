import * as z from "zod";

/** Where a Volume's data comes from when it is restored on another Server. */
const recoverySourceZodModel = z.enum(["CONTINUOUS", "VOLUME_BACKUP", "DATABASE_BACKUP", "EMPTY"]);

/** A restore of an App's Volumes on another Server after its Server was lost, under way or ended. */
const serverLossRecoveryZodModel = z.object({
    id: z.string(),
    /** AUTOMATIC: a Continuous PostgreSQL relocated by itself; RESTORE: someone chose Restore on another Server. */
    kind: z.enum(["AUTOMATIC", "RESTORE"]),
    /** RESTORING the Volumes, DEPLOYING the Apps, restoring a database's Backup (DATABASE), COMPLETED or FAILED. */
    phase: z.enum(["RESTORING", "DEPLOYING", "DATABASE", "COMPLETED", "FAILED"]),
    error: z.string().nullable(),
    /** Whether the restored Volumes took the place of those on the lost Server, which are the App's until then. */
    swapped: z.boolean(),
    /** When the Server was lost (its last renewal). */
    lostAt: z.date(),
    lostServerName: z.string(),
    targetServerName: z.string().nullable(),
    /** The time the restored data reaches back to: the oldest of its Backups, or the end of a database's archive. */
    dataUpTo: z.date().nullable(),
    /**
     * A restored Continuous PostgreSQL's last replayed commit, the time until which it holds every commit, and what
     * they mean for the writes after them.
     */
    lastCommitAt: z.date().nullable(),
    completeUntil: z.date().nullable(),
    lastCommit: z.string().nullable(),
    createdAt: z.date(),
    finishedAt: z.date().nullable(),
});

/** A Server Volumes could go to, with the room it has left and why it cannot take them, or null when it can. */
export const volumeTargetZodModel = z.object({
    id: z.string(),
    name: z.string(),
    roomBytes: z.number().nullable(),
    refusal: z.string().nullable(),
});

/** What "Restore on another Server" would do for an App, and the restore under way or last ended. */
export const serverLossZodModel = z.object({
    /** The App's Server while it is lost; null otherwise. */
    lostServer: z.object({ id: z.string(), name: z.string(), lostAt: z.date() }).nullable(),
    /** Why the App cannot be restored on another Server now; null when it can. */
    refusal: z.string().nullable(),
    /** The Apps restored together: every App whose Volumes go with this one's. */
    apps: z.array(z.object({ id: z.string(), name: z.string() })),
    volumes: z.array(
        z.object({
            id: z.string(),
            appName: z.string(),
            containerMountPath: z.string(),
            source: recoverySourceZodModel,
            /** Until when its data holds every write; null when it starts empty. */
            backupAt: z.date().nullable(),
            /** Says that its image there is larger than the Volume, as its restore needs the room; null otherwise. */
            enlarged: z.string().nullable(),
        }),
    ),
    /** The oldest time the restored data reaches back to; null when a Volume starts empty. */
    dataUpTo: z.date().nullable(),
    /** The last commit a Continuous PostgreSQL's Backups hold, when known: an idle one's is older than `dataUpTo`. */
    lastCommitAt: z.date().nullable(),
    /** The writes the restore cannot bring back, and the warning for a Server that is only unreachable. */
    window: z.string().nullable(),
    targets: z.array(volumeTargetZodModel),
    recovery: serverLossRecoveryZodModel.nullable(),
});
export type ServerLossModel = z.infer<typeof serverLossZodModel>;

/** A Volume's copy kept apart on a Server after it was restored on another one. */
export const returnedVolumeZodModel = z.object({
    handle: z.string(),
    mountPath: z.string(),
    serverName: z.string(),
    sizeBytes: z.number(),
    /** When the restore elsewhere set it apart. */
    createdAt: z.date(),
    /** When its Server moved it to returned/; null while the Server is away. */
    returnedAt: z.date().nullable(),
    /** The SHA-256 of its image, which the gzipped download decompresses to. */
    sha256: z.string().nullable(),
    /** Its download is offered until then; it is deleted after. */
    expiresAt: z.date().nullable(),
});
export type ReturnedVolumeModel = z.infer<typeof returnedVolumeZodModel>;

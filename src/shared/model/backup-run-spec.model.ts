import * as z from "zod";

const runStorageModel = z.object({
    endpoint: z.string(),
    region: z.string(),
    bucket: z.string().min(1),
    accessKey: z.string().min(1),
    secretKey: z.string().min(1),
    /** Short-lived credentials, such as Fastploy Backups', come with a session token. */
    sessionToken: z.string().min(1).optional(),
    usePathStyle: z.boolean(),
    skipTlsVerify: z.literal(false),
    storageClass: z.string().optional(),
});

const backupRunSpecBaseModel = z.object({
    version: z.literal(1),
    action: z.enum(["BACKUP", "RESTORE", "VERIFY", "PHYSICAL_BACKUP", "PHYSICAL_RESTORE", "WAL_STREAM"]),
    engine: z.enum(["POSTGRESQL", "MYSQL", "MARIADB", "MONGODB", "CLICKHOUSE", "VOLUME"]),
    organizationId: z.string().min(1),
    computeId: z.string().min(1),
    environmentId: z.string().min(1),
    policyId: z.string().min(1),
    runId: z.string().min(1),
    artifactId: z.string().uuid(),
    objectKey: z.string().min(1),
    recoveryKey: z.string().min(1),
    sourceIdentityFingerprint: z
        .string()
        .regex(/^[a-f0-9]{64}$/)
        .optional(),
    database: z
        .object({
            host: z.string().min(1),
            port: z.number().int().min(1).max(65_535),
            name: z.string().min(1),
            username: z.string().min(1),
            password: z.string().min(1),
            version: z.string().min(1),
            sslMode: z.string().optional(),
            authSource: z.string().optional(),
            /** The database a restored Backup was taken from; MongoDB restores its collections into `name`. */
            sourceName: z.string().min(1).optional(),
        })
        .optional(),
    /**
     * A Volume Backup's files: the snapshot a Backup reads, or the new Volume a restore writes; also the new Volume a
     * Continuous PostgreSQL restore writes its data directory into. A database dump's restore and Test restore name the
     * Volume their database fills, which the runner only watches.
     */
    volume: z
        .object({
            path: z
                .string()
                .regex(/^\/[^\0]+$/)
                .refine((path) => !path.split("/").some((part) => part === "." || part === ".."), "A clean path."),
        })
        .optional(),
    /** What a restore into a running database loads, so the runner checks its Volume's room before it empties it. */
    dump: z
        .object({
            /** What the database took when it was backed up; 0 when that was not recorded. */
            dataBytes: z.number().int().nonnegative(),
            dumpBytes: z.number().int().positive(),
            /** The copy saved first, which has to fit too; a restore that puts it back has none. */
            savedDumpBytes: z.number().int().positive().optional(),
            /** It loads however little room there is: the database is empty, and its Volume cannot grow. */
            anyRoom: z.boolean().optional(),
        })
        .optional(),
    /** A WAL stream carries none: it reads its credential from the file its Agent keeps fresh. */
    storage: runStorageModel.optional(),
    physical: z
        .object({
            type: z.enum(["FULL", "INCREMENTAL"]),
            slotName: z.string().regex(/^[a-z_][a-z0-9_]{0,62}$/),
            manifestObjectKey: z.string().min(1),
            parentArtifactId: z.string().uuid().optional(),
            parentManifestObjectKey: z.string().min(1).optional(),
            /** The WAL stream's slot, which a Backup creates first so WAL from its start on stays until streamed. */
            walSlotName: z
                .string()
                .regex(/^[a-z_][a-z0-9_]{0,62}$/)
                .optional(),
            /**
             * An incremental Backup's read-only credential for the schedule's Backups, its parent's manifest among them:
             * the run's own credential writes only its own objects.
             */
            parentStorage: runStorageModel.optional(),
        })
        .optional(),
    physicalRestore: z
        .object({
            artifacts: z
                .array(
                    z.object({
                        type: z.enum(["FULL", "INCREMENTAL"]),
                        artifactId: z.string().uuid(),
                        objectKey: z.string().min(1),
                        manifestObjectKey: z.string().min(1),
                        codec: z.enum(["ZSTD", "NONE"]),
                        timelineId: z.string().regex(/^\d+$/),
                        walEnd: z.string().regex(/^[0-9A-F]+\/[0-9A-F]+$/),
                        completedAt: z.string().datetime(),
                    }),
                )
                .min(1),
            includeWal: z.boolean().optional(),
            walObjectPrefix: z.string().min(1).optional(),
            recoveryTargetTime: z.string().datetime().optional(),
            /**
             * A restore to the latest data: the database's Volume as saved once it stopped, bound read-only. The runner
             * replays the WAL to where it stopped, once the archive holds it.
             */
            savedVolumePath: z.string().startsWith("/").optional(),
            /** A Test restore: its Volume is thrown away once the runner looked at the recovered database. */
            verify: z.boolean().optional(),
            /** The database's user, who owns the restored files and runs recovery. */
            ownerUid: z.number().int().min(1),
            ownerGid: z.number().int().min(0),
        })
        .optional(),
    wal: z
        .object({
            slotName: z.string().regex(/^[a-z_][a-z0-9_]{0,62}$/),
            objectPrefix: z.string().min(1),
            /** WAL goes to `<objectPrefix>/<generation>/`; each restore of the database starts the next generation. */
            generation: z.number().int().min(1),
            credentialFile: z.string().regex(/^\/[^\0]+$/),
            /** How often the segment being written is uploaded as it stands. */
            uploadIntervalSeconds: z.number().int().min(1).max(3_600),
        })
        .optional(),
});

type BackupRunSpec = z.infer<typeof backupRunSpecBaseModel>;
type SpecRefinement = (spec: BackupRunSpec, context: z.RefinementCtx) => void;

const issue = (context: z.RefinementCtx, path: string, message: string): void => {
    context.addIssue({ code: "custom", message, path: [path] });
};

const refinements: SpecRefinement[] = [
    (spec, context) => {
        if (spec.engine !== "VOLUME" && !spec.database) issue(context, "database", "Database connection is required.");
    },
    (spec, context) => {
        if (spec.engine !== "VOLUME") {
            if (Boolean(spec.dump) !== (spec.action === "RESTORE" && Boolean(spec.volume)))
                issue(context, "dump", "A restore into a running database's Volume names the dump it loads.");
            if (
                spec.action !== "RESTORE" &&
                Boolean(spec.volume) !== ["PHYSICAL_RESTORE", "VERIFY"].includes(spec.action)
            )
                issue(context, "volume", "A physical restore and a Test restore name the Volume they fill.");
            return;
        }
        if (!spec.volume) issue(context, "volume", "The Volume's path is required.");
        if (spec.database) issue(context, "database", "A Volume Backup has no database.");
        // A Test restore of a Volume Backup is a restore into a throwaway Volume.
        if (!["BACKUP", "RESTORE"].includes(spec.action))
            issue(context, "action", "A Volume Backup is backed up or restored.");
    },
    (spec, context) => {
        if (spec.action === "PHYSICAL_BACKUP" && (spec.engine !== "POSTGRESQL" || !spec.physical)) {
            issue(context, "physical", "PostgreSQL physical settings are required.");
        }
    },
    (spec, context) => {
        if (spec.action !== "PHYSICAL_BACKUP" && spec.physical) {
            issue(context, "physical", "Physical settings are not valid for this action.");
        }
    },
    (spec, context) => {
        if (spec.action === "PHYSICAL_RESTORE" && (spec.engine !== "POSTGRESQL" || !spec.physicalRestore)) {
            issue(context, "physicalRestore", "PostgreSQL restore chain is required.");
        }
    },
    (spec, context) => {
        if (spec.action !== "PHYSICAL_RESTORE" && spec.physicalRestore) {
            issue(context, "physicalRestore", "Physical restore chain is not valid for this action.");
        }
    },
    (spec, context) => {
        if (spec.action === "WAL_STREAM" && (spec.engine !== "POSTGRESQL" || !spec.wal)) {
            issue(context, "wal", "PostgreSQL WAL settings are required.");
        }
    },
    (spec, context) => {
        if ((spec.action === "WAL_STREAM") === Boolean(spec.storage))
            issue(context, "storage", "A WAL stream reads its credential from a file; every other run carries one.");
    },
    (spec, context) => {
        if (spec.action !== "WAL_STREAM" && spec.wal)
            issue(context, "wal", "WAL settings are not valid for this action.");
    },
    (spec, context) => {
        if (spec.physicalRestore?.includeWal && !spec.physicalRestore.walObjectPrefix) {
            issue(context, "physicalRestore", "WAL object prefix is required.");
        }
    },
    (spec, context) => {
        if (
            !spec.physicalRestore?.includeWal &&
            (spec.physicalRestore?.walObjectPrefix || spec.physicalRestore?.recoveryTargetTime)
        ) {
            issue(context, "physicalRestore", "WAL replay must be enabled.");
        }
    },
    (spec, context) => {
        if (
            spec.physical?.type === "INCREMENTAL" &&
            (!spec.physical.parentArtifactId || !spec.physical.parentManifestObjectKey || !spec.physical.parentStorage)
        ) {
            issue(context, "physical", "Incremental Backup parent is required.");
        }
        if (spec.physical?.type === "FULL" && spec.physical.parentStorage) {
            issue(context, "physical", "A full Backup reads no parent.");
        }
    },
];

export const backupRunSpecModel = backupRunSpecBaseModel.superRefine((spec, context) => {
    for (const refine of refinements) refine(spec, context);
});

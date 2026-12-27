import * as z from "zod";
import {
    byteCountZodModel,
    portZodModel,
    recordIdZodModel,
    revisionZodModel,
    sealedZodModel,
    sha256HexZodModel,
    timestampZodModel,
    volumeNameZodModel,
} from "./formats";

/** Names its container, its logs and its terminal. */
const replicaIdZodModel = z.string().regex(/^[a-z0-9][a-z0-9-]{0,62}$/);
const argumentsZodModel = z.array(z.string().max(32_768)).max(1024);
const secondsZodModel = z.number().int().min(0).max(86_400);
const signalNameZodModel = z.string().regex(/^SIG[A-Z0-9]+$/);
const imageByDigestZodModel = z.string().regex(/^[^\s@]+@sha256:[a-f0-9]{64}$/);
const absolutePathZodModel = z.string().startsWith("/").max(4096);

const probeZodModel = z.strictObject({
    http: z
        .strictObject({
            port: portZodModel,
            path: z.string().startsWith("/").max(2048),
            /** Without verifying the certificate, since the check reaches the Replica by its address. */
            https: z.boolean(),
            headers: z.array(z.strictObject({ name: z.string().min(1).max(256), value: z.string().max(4096) })).max(32),
        })
        .nullable(),
    tcp: z.strictObject({ port: portZodModel }).nullable(),
    command: argumentsZodModel.min(1).nullable(),
    initialDelaySeconds: secondsZodModel,
    periodSeconds: secondsZodModel.min(1),
    timeoutSeconds: secondsZodModel.min(1),
    failureThreshold: z.number().int().min(1).max(10_000),
    successThreshold: z.number().int().min(1).max(10_000),
});

const volumeMountZodModel = z.strictObject({
    volume: volumeNameZodModel,
    path: absolutePathZodModel,
    readOnly: z.boolean(),
    snapshot: volumeNameZodModel.nullable(),
});

/**
 * The image is always a reference by digest; `command` replaces its entrypoint and `args` its command, null keeping the
 * image's. `sealed` is the SHA-256 of the sealed bundle; such a container starts through fastploy-init, which expands
 * `$(NAME)` in `command` and `args`. `preStop` runs before the stop signal, within the grace period (PostgreSQL's
 * CHECKPOINT).
 */
const runtimeSpecZodModel = z.strictObject({
    image: imageByDigestZodModel,
    command: argumentsZodModel.nullable(),
    args: argumentsZodModel.nullable(),
    sealed: sha256HexZodModel.nullable(),
    workingDir: z.string().startsWith("/").max(4096).nullable(),
    user: z
        .strictObject({
            uid: z.number().int().min(0).max(4_294_967_294),
            gid: z.number().int().min(0).max(4_294_967_294),
        })
        .nullable(),
    resources: z.strictObject({
        cpuLimitMillis: z.number().int().min(1).nullable(),
        cpuReservationMillis: z.number().int().min(1).nullable(),
        memoryLimitBytes: byteCountZodModel.min(4 * 1024 * 1024).nullable(),
        pidsLimit: z.number().int().min(1).nullable(),
    }),
    /** Null stops the container with its image's own signal (STOPSIGNAL, else SIGTERM). */
    stopSignal: signalNameZodModel.nullable(),
    gracePeriodSeconds: secondsZodModel,
    startup: probeZodModel.nullable(),
    readiness: probeZodModel.nullable(),
    /**
     * Each staged once on this Server for every container that binds it. With `snapshot`, that snapshot is bound
     * instead, always read-only.
     */
    volumes: z.array(volumeMountZodModel).max(64),
    preStop: argumentsZodModel.min(1).nullable(),
    /**
     * A database's extensions, each at `root/<name>`. An image added to a running container's spec is mounted without a
     * restart; one removed stays until the container is made again. Which images are mounted never replaces a container
     * by itself.
     */
    imageMounts: z
        .strictObject({
            root: absolutePathZodModel,
            images: z
                .array(
                    z.strictObject({
                        name: z.string().regex(/^[a-z0-9][a-z0-9_-]{0,62}$/),
                        image: imageByDigestZodModel,
                    }),
                )
                .max(32),
        })
        .nullable(),
    /**
     * The Agent writes `chain` to `tls.crt` and the sealed key to `tls.key`, bound read-only at `path`. A renewed
     * certificate is written into the running container and `reload` runs in it; it never replaces the container.
     */
    certificate: z
        .strictObject({
            path: absolutePathZodModel,
            chain: z
                .string()
                .startsWith("-----BEGIN CERTIFICATE-----")
                .max(64 * 1024),
            sealedKey: sealedZodModel,
            reload: argumentsZodModel.min(1),
        })
        .nullable(),
});

/** A Cron job, a Continuous PostgreSQL database or a volume. */
export const leaseWorkloadZodModel = z.string().regex(/^(cron|postgres|volume):[A-Za-z0-9_-]{1,64}$/);
/** Raised on every move of a fenceable workload. */
const ownershipEpochZodModel = z.strictObject({
    workload: leaseWorkloadZodModel,
    epoch: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER),
});
export type AgentOwnershipEpoch = z.infer<typeof ownershipEpochZodModel>;

/**
 * Only the backup runner's tasks, a Test restore's throwaway database and a PostgreSQL upgrade bind volumes; only an
 * upgrade mounts images, both majors'; a Cron job's binds and mounts none, a sidecar mounts its extensions.
 */
const taskSpecZodModel = runtimeSpecZodModel.extend({
    startup: z.null(),
    readiness: z.null(),
    preStop: z.null(),
    certificate: z.null(),
});
const volumelessTaskSpecZodModel = taskSpecZodModel.extend({ volumes: z.tuple([]), imageMounts: z.null() });

/**
 * Production outranks previews and previews builds when a Server runs short; DRAIN keeps a container running out of the
 * proxy's rotation, STOP stops and removes it. A Replica's role (APP, POOLER, BACKUP) is the identity its address gets in
 * the Traffic rules.
 */
export const workloadsDesiredZodModel = z.strictObject({
    /**
     * The Agent refuses a lower generation than the one it applied, or the same generation with another revision, which
     * only a control plane restored from an earlier point sends.
     */
    generation: z.number().int().min(1).max(Number.MAX_SAFE_INTEGER),
    replicas: z
        .array(
            z.strictObject({
                id: replicaIdZodModel,
                app: recordIdZodModel,
                environment: recordIdZodModel,
                role: z.enum(["APP", "POOLER", "BACKUP"]),
                priority: z.enum(["PRODUCTION", "PREVIEW", "BUILD"]),
                state: z.enum(["RUN", "DRAIN", "STOP"]),
                spec: runtimeSpecZodModel,
                /**
                 * The Agent binds the policy's spool at `/wal/queue` and writes its WAL storage credential to
                 * `/run/fastploy/storage/credential.json`, again each time a new one arrives, without a restart.
                 */
                walStream: z.strictObject({ policy: recordIdZodModel }).nullable(),
            }),
        )
        .max(1024)
        .refine(
            (replicas) => replicas.every((replica) => (replica.role === "BACKUP") === (replica.walStream !== null)),
            {
                message: "A WAL stream, and only a WAL stream, is a BACKUP Replica.",
            },
        ),
    ownership: z.array(ownershipEpochZodModel).max(4096),
    /**
     * Five cron fields on UTC; the App's current spec runs `command` with `sh -c`; due times from `since` on are this
     * Server's.
     */
    cronJobs: z
        .array(
            z.strictObject({
                id: z.string().regex(/^[A-Za-z0-9_-]{1,64}$/),
                app: recordIdZodModel,
                environment: recordIdZodModel,
                priority: z.enum(["PRODUCTION", "PREVIEW"]),
                schedule: z.string().min(9).max(200),
                command: z.string().min(1).max(4000),
                spec: volumelessTaskSpecZodModel,
                timeoutSeconds: secondsZodModel.min(1),
                since: timestampZodModel,
            }),
        )
        .max(4096),
    /** This Server's Volumes that grow by themselves before they are full; an Agent without `volume.growth` gets none. */
    volumes: z
        .array(z.strictObject({ volume: volumeNameZodModel, maxBytes: byteCountZodModel.min(1) }))
        .max(4096)
        .optional(),
});

/** Runs the spec (no checks) until it exits or `timeoutSeconds` pass. */
export const taskRunZodModel = z.strictObject({
    id: replicaIdZodModel,
    app: recordIdZodModel,
    environment: recordIdZodModel,
    priority: z.enum(["PRODUCTION", "PREVIEW"]),
    spec: taskSpecZodModel,
    timeoutSeconds: secondsZodModel.min(1),
    /** Refused while a Run of it goes on or it is fenced; null for any other task. */
    cronJob: z
        .string()
        .regex(/^[A-Za-z0-9_-]{1,64}$/)
        .nullable(),
    /**
     * Such as the throwaway database a Test restore restores into. No checks, snapshots or stop command. Needs the
     * capability `tasks.sidecars`, and `tasks.sidecarVolumes` for its volumes.
     */
    sidecars: z
        .array(
            z.strictObject({
                name: z.string().regex(/^[a-z][a-z0-9-]{0,31}$/),
                spec: taskSpecZodModel.extend({
                    volumes: z.array(volumeMountZodModel.extend({ snapshot: z.null() })).max(64),
                }),
            }),
        )
        .max(4),
    /**
     * `TASK` reaches what its App reaches; `BACKUP` reaches the resolver, the internet (its storage) and its database
     * only.
     */
    role: z.enum(["TASK", "BACKUP"]),
});

/** The task's own result then says it was cancelled. */
export const taskCancelZodModel = z.strictObject({ id: replicaIdZodModel });

/**
 * Its address once its container started (on a RUNNING result too), then its exit code (null when it never ran) and
 * whether OOM, its timeout or a cancel ended it.
 */
export const taskRunResultZodModel = z.strictObject({
    address: z.ipv4().nullable(),
    exitCode: z.number().int().nullable(),
    oomKilled: z.boolean(),
    timedOut: z.boolean(),
    cancelled: z.boolean(),
    /** A Run now of a Cron job its Server fenced. */
    fenced: z.boolean(),
    /**
     * It may have run, and how it ended is unknown, as after its Server restarted. Missing from an Agent that waits for
     * its update.
     */
    lost: z.boolean().optional(),
});

export type AgentTaskRun = z.infer<typeof taskRunZodModel>;
export type AgentTaskRunResult = z.infer<typeof taskRunResultZodModel>;

export type AgentRuntimeSpec = z.infer<typeof runtimeSpecZodModel>;
export type AgentProbe = z.infer<typeof probeZodModel>;
export type AgentWorkloadsDesired = z.infer<typeof workloadsDesiredZodModel>;

const containerStatusZodModel = z.strictObject({
    id: replicaIdZodModel,
    app: recordIdZodModel,
    environment: recordIdZodModel,
    phase: z.enum(["PULLING", "STARTING", "RUNNING", "BACKOFF", "STOPPED", "FAILED"]),
    ready: z.boolean(),
    restarts: z.number().int().min(0),
    /** A run of 10 minutes starts the count again, and so does its Server's restart, which is no crash. */
    crashes: z.number().int().min(0),
    startedAt: timestampZodModel.nullable(),
    readySince: timestampZodModel.nullable(),
    lastExit: z
        .strictObject({
            code: z.number().int(),
            signal: signalNameZodModel.nullable(),
            oomKilled: z.boolean(),
            finishedAt: timestampZodModel,
            output: z.string().max(8192),
        })
        .nullable(),
    message: z.string().max(4000).nullable(),
    ports: z.array(portZodModel),
    /** Null before its first start. */
    address: z.ipv4().nullable(),
});
export type AgentContainerStatus = z.infer<typeof containerStatusZodModel>;

export const agentRuntimeContainersZodModel = z.strictObject({
    revision: revisionZodModel.nullable(),
    healthy: z.boolean(),
    containers: z.array(containerStatusZodModel),
});

/** PostgreSQL keeps it as a bigint, and JSON carries it exactly up to 2^53. */
const sequenceZodModel = z.number().int().min(0).max(Number.MAX_SAFE_INTEGER);

/**
 * Ages are on the Agent's `CLOCK_BOOTTIME`; a member's contact is null when none came within that time. `held` marks
 * workloads the Server owns at that epoch.
 */
const leaseReportZodModel = z.strictObject({
    watchingMs: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER),
    contacts: z
        .array(
            z.strictObject({
                server: recordIdZodModel,
                ageMs: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER).nullable(),
            }),
        )
        .max(256),
    epochs: z.array(ownershipEpochZodModel.extend({ held: z.boolean() })).max(4096),
    /** 0 before the first. */
    generation: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER),
});
export type AgentLeaseReport = z.infer<typeof leaseReportZodModel>;

/**
 * Carried by heartbeats until one is answered; recorded by ID, so a Run sent twice is one. A SKIPPED one stands for
 * `skipped` due times from `dueAt` on; `cancelled` says a `task.cancel` that named it stopped it, `fenced` that the
 * lease did, `lost` that a restarted Agent found no container of it.
 */
const cronRunZodModel = z.strictObject({
    id: z.uuid(),
    job: z.string().regex(/^[A-Za-z0-9_-]{1,64}$/),
    app: recordIdZodModel,
    epoch: z.number().int().min(0),
    command: z.string().max(4000),
    dueAt: timestampZodModel,
    state: z.enum(["RUNNING", "SUCCEEDED", "FAILED", "SKIPPED"]),
    skipped: z.number().int().min(0),
    startedAt: timestampZodModel.nullable(),
    /** Its container's once it started, for the Traffic rules; missing from an Agent that waits for its update. */
    address: z.ipv4().nullable().optional(),
    finishedAt: timestampZodModel.nullable(),
    timeoutSeconds: secondsZodModel,
    exitCode: z.number().int().nullable(),
    oomKilled: z.boolean(),
    timedOut: z.boolean(),
    /** Missing from an Agent that waits for its update, whose heartbeat must still renew its lease. */
    cancelled: z.boolean().optional(),
    fenced: z.boolean(),
    lost: z.boolean(),
    error: z.string().max(4000).nullable(),
});
export type AgentCronRun = z.infer<typeof cronRunZodModel>;

/**
 * `epoch` names the journal; `sequence` is the last event's for events, the snapshot's position, and the journal's last
 * for a heartbeat; `digest` is the SHA-256 of the journal's state at `sequence`. Only a snapshot holds containers;
 * `lease` and `cronRuns` are the heartbeat's alone.
 */
export const agentRuntimeReportZodModel = z.strictObject({
    kind: z.enum(["events", "snapshot", "heartbeat"]),
    epoch: z.string().regex(/^[a-f0-9]{32}$/),
    sequence: sequenceZodModel,
    sentAt: timestampZodModel,
    healthy: z.boolean(),
    /**
     * The usual eviction thresholds: under 100 MiB memory available, under 10% disk free where the runtime keeps its
     * data, or over 90% of process IDs used.
     */
    pressure: z.strictObject({ memory: z.boolean(), disk: z.boolean(), pids: z.boolean() }),
    digest: sha256HexZodModel,
    revisions: z.strictObject({ workloads: revisionZodModel.nullable() }),
    events: z
        .array(
            z.strictObject({
                sequence: sequenceZodModel.min(1),
                at: timestampZodModel,
                replica: replicaIdZodModel,
                /** Null once its Replica left the workloads document. */
                container: containerStatusZodModel.nullable(),
            }),
        )
        .max(1000),
    containers: z.array(containerStatusZodModel).max(1024),
    lease: leaseReportZodModel.nullable(),
    /** Runs the control plane has not taken as they stand. */
    cronRuns: z.array(cronRunZodModel).max(200),
});
export type AgentRuntimeReport = z.infer<typeof agentRuntimeReportZodModel>;

/**
 * Answering a heartbeat, it renews the lease: the Server's current workloads revision and the epoch of every fenceable
 * workload it owns.
 */
export const agentRuntimeRecordedZodModel = z.strictObject({
    sequence: sequenceZodModel,
    snapshot: z.boolean(),
    lease: z
        .strictObject({ revision: revisionZodModel.nullable(), epochs: z.array(ownershipEpochZodModel).max(4096) })
        .nullable(),
});

/**
 * Read when asked. Counters count from the Server's boot or the container's run: CPU in microseconds, disk bytes, and
 * network bytes (a container's on its veth, null without one).
 */
export const agentRuntimeStatsZodModel = z.strictObject({
    at: timestampZodModel,
    server: z.strictObject({
        bootedAt: timestampZodModel,
        cpuUsageMicros: byteCountZodModel,
        memoryBytes: byteCountZodModel,
        networkRxBytes: byteCountZodModel,
        networkTxBytes: byteCountZodModel,
        diskUsedBytes: byteCountZodModel,
        diskCapacityBytes: byteCountZodModel,
    }),
    containers: z.array(
        z.strictObject({
            id: replicaIdZodModel,
            startedAt: timestampZodModel.nullable(),
            cpuUsageMicros: byteCountZodModel,
            memoryBytes: byteCountZodModel,
            memoryLimitBytes: byteCountZodModel.nullable(),
            pids: z.number().int().min(0),
            ioReadBytes: byteCountZodModel,
            ioWriteBytes: byteCountZodModel,
            networkRxBytes: byteCountZodModel.nullable(),
            networkTxBytes: byteCountZodModel.nullable(),
            volumes: z.array(
                z.strictObject({
                    volume: volumeNameZodModel,
                    usedBytes: byteCountZodModel,
                    capacityBytes: byteCountZodModel,
                }),
            ),
        }),
    ),
});
export type AgentRuntimeStats = z.infer<typeof agentRuntimeStatsZodModel>;

/** For a registry the control plane cannot reach. The credential is sealed to the Server, or null. */
export const agentImageResolveZodModel = z.strictObject({
    image: z.string().min(1).max(512),
    registry: sealedZodModel.nullable(),
});
export type AgentImageResolve = z.infer<typeof agentImageResolveZodModel>;

/** The top-level digest, or the registry's problem in its own words. */
export const agentImageResolvedZodModel = z.union([
    z.strictObject({ digest: z.string().regex(/^sha256:[a-f0-9]{64}$/), problem: z.null(), error: z.null() }),
    z.strictObject({
        digest: z.null(),
        problem: z.enum(["unauthorized", "forbidden", "not_found", "unreachable"]),
        error: z.string().max(4000),
    }),
]);
export type AgentImageResolved = z.infer<typeof agentImageResolvedZodModel>;

/** The logs stream answers JSON lines of these. */
export const agentLogEntryZodModel = z.strictObject({
    time: timestampZodModel,
    stream: z.enum(["stdout", "stderr"]),
    log: z.string(),
});
export type AgentLogEntry = z.infer<typeof agentLogEntryZodModel>;

/**
 * Every later frame is binary, its first byte the channel: 0 stdin, 1 stdout, 2 stderr, 3 exit, 4 resize, 5 close
 * stdin.
 */
export const agentExecRequestZodModel = z.strictObject({
    environment: recordIdZodModel,
    command: argumentsZodModel.min(1),
    tty: z.boolean(),
    stdin: z.boolean(),
    columns: z.number().int().min(0).max(1000),
    rows: z.number().int().min(0).max(1000),
    timeoutSeconds: secondsZodModel.min(1).nullable(),
});

/** On channel 3. */
export const agentExecExitZodModel = z.strictObject({
    code: z.number().int(),
    signal: signalNameZodModel.nullable(),
    /** The kernel killed it for the container's memory. */
    oomKilled: z.boolean(),
    error: z.string().max(4000).nullable(),
});
export type AgentExecExit = z.infer<typeof agentExecExitZodModel>;

/** On channel 4. */
export const agentExecResizeZodModel = z.strictObject({
    columns: z.number().int().min(1).max(1000),
    rows: z.number().int().min(1).max(1000),
});

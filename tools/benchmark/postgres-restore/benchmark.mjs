// How long a Continuous PostgreSQL restore takes for a sizeable database, and how much data the WAL stream risks,
// measured on this machine with Docker: PostgreSQL 18 filled by pgbench, the backup runner built from
// backup-runner/ streaming its WAL and taking a full base backup into MinIO, pgbench writing for a minute, the
// Server lost at once, and the runner restoring the database into a new folder to the end of its WAL, as a restore's
// task does into a new Volume. See tools/benchmark/README.md.
import { execFileSync, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { CreateBucketCommand, S3Client } from "@aws-sdk/client-s3";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");

export const title = "Continuous PostgreSQL: restore time and recovery point";

export const goals = [
    { metric: "restoreMinutesPer10GiB", label: "Restore, per 10 GiB of database", target: 15, unit: "min" },
    { metric: "recoveryPointSeconds", label: "Recovery point when the Server is lost", target: 10, unit: "s" },
    {
        metric: "restoredRowsMatch",
        label: "Restored rows match the source's",
        target: 1,
        unit: "",
        lowerIsBetter: false,
    },
];

/** The images the integration specs use: PostgreSQL 18 with its tools, and MinIO. */
const POSTGRES = "postgres:18.7-trixie@sha256:f5cbc081c25690710f3fc6f4c61a7565382bae01ca0d0f2028a53d7926b85a20";
const MINIO =
    "pgsty/minio:RELEASE.2026-08-04T00-00-00Z@sha256:b6bfe7239bfc83fb90d31612d9704d86039dd714f7904b3f1ad68f211e602372";
/** pgbench's scale factor 1 is about 15 MiB of tables and indexes. */
const MIB_PER_SCALE = 15;

/**
 * The metrics from what was measured: the restore's minutes scaled to 10 GiB of database, the recovery point as the
 * time between the source's last pgbench transaction and the restored one's, and whether the restored rows are the
 * source's up to that point.
 */
export function metricsOf({ databaseBytes, restoreMs, sourceLastAt, restoredLastAt, sourceDigest, restoredDigest }) {
    const tenGiB = 10 * 1024 ** 3;
    return {
        restoreMinutesPer10GiB: databaseBytes > 0 ? (restoreMs / 60_000) * (tenGiB / databaseBytes) : null,
        recoveryPointSeconds:
            sourceLastAt && restoredLastAt ? (Date.parse(sourceLastAt) - Date.parse(restoredLastAt)) / 1000 : null,
        restoredRowsMatch: sourceDigest && sourceDigest === restoredDigest ? 1 : 0,
    };
}

function docker(...args) {
    return execFileSync("docker", args, { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 }).trim();
}

const sh = (container, script) => docker("exec", container, "sh", "-ec", script);
const psql = (container, sql, connection = "-U app -d app") =>
    sh(container, `psql ${connection} -v ON_ERROR_STOP=1 -Atc "${sql.replaceAll('"', '\\"')}"`);
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** Runs the runner in the container with the spec, as root, and answers its result. */
function runRunner(container, spec) {
    const write = spawnSync("docker", ["exec", "-i", container, "sh", "-c", "cat > /run/spec.json"], {
        input: JSON.stringify(spec),
    });
    if (write.status !== 0) throw new Error(`writing the spec failed: ${String(write.stderr)}`);
    const output = sh(container, "/usr/local/bin/fastploy-backup-runner --spec /run/spec.json --tools /tools 2>&1");
    return JSON.parse(output.split("\n").at(-1));
}

const ISO = (value) => `to_char(${value} AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`;
const DIGEST = (bound) =>
    `SELECT count(*) || ':' || md5(string_agg(tid || '/' || bid || '/' || aid || '/' || delta, ',' ORDER BY mtime, aid)) FROM pgbench_history WHERE mtime <= '${bound}'`;

/** The run's containers, network, runner binary folder, and the storage and spec base its runner tasks share. */
function setUp() {
    const suffix = randomUUID().slice(0, 8);
    const [storage, source, runner] = ["storage", "source", "runner"].map(
        (name) => `fp-restore-bench-${name}-${suffix}`,
    );
    const organizationId = "benchmark";
    const policyId = randomUUID();
    return {
        network: `fp-restore-bench-${suffix}`,
        storage,
        source,
        runner,
        binaries: mkdtempSync(path.join(os.tmpdir(), "fastploy-restore-bench-")),
        policyId,
        prefix: `organizations/${organizationId}/backup-policies/${policyId}/runs`,
        storageOf: {
            endpoint: "http://storage:9000",
            region: "us-east-1",
            bucket: "backups",
            accessKey: "fastploy-bench",
            secretKey: "fastploy-bench-secret",
            usePathStyle: true,
            skipTlsVerify: false,
        },
        base: {
            version: 1,
            engine: "POSTGRESQL",
            organizationId,
            computeId: "benchmark",
            environmentId: "benchmark",
            policyId,
            recoveryKey: "benchmark-recovery-key",
            database: {
                host: "source",
                port: 5432,
                name: "app",
                username: "app",
                password: "app-password",
                version: "18",
                sslMode: "disable",
            },
        },
    };
}

/** The backup runner, built from backup-runner/ for Linux on this machine's architecture. */
function buildRunner({ binaries }) {
    execFileSync("go", ["build", "-o", path.join(binaries, "runner"), "./cmd/fastploy-backup-runner"], {
        cwd: path.join(root, "backup-runner"),
        env: {
            ...process.env,
            CGO_ENABLED: "0",
            GOOS: "linux",
            GOARCH: process.arch === "arm64" ? "arm64" : "amd64",
        },
    });
}

/** MinIO, the source PostgreSQL with WAL for streaming, and the runner's container with PostgreSQL 18's tools. */
function startContainers({ network, storage, source, runner, binaries, storageOf, base }) {
    docker("network", "create", network);
    docker(
        "run",
        "-d",
        "--name",
        storage,
        "--network",
        network,
        "--network-alias",
        "storage",
        "-p",
        "127.0.0.1::9000",
        "-e",
        `MINIO_ROOT_USER=${storageOf.accessKey}`,
        "-e",
        `MINIO_ROOT_PASSWORD=${storageOf.secretKey}`,
        MINIO,
        "server",
        "/data",
    );
    docker(
        "run",
        "-d",
        "--name",
        source,
        "--network",
        network,
        "--network-alias",
        "source",
        "--shm-size",
        "1g",
        "-e",
        "POSTGRES_DB=app",
        "-e",
        "POSTGRES_USER=app",
        "-e",
        `POSTGRES_PASSWORD=${base.database.password}`,
        POSTGRES,
        "postgres",
        "-c",
        "wal_level=replica",
        "-c",
        "summarize_wal=on",
        "-c",
        "max_wal_size=4GB",
        "-c",
        "max_wal_senders=10",
        "-c",
        "max_replication_slots=10",
    );
    docker(
        "run",
        "-d",
        "--name",
        runner,
        "--network",
        network,
        "--entrypoint",
        "sh",
        POSTGRES,
        "-c",
        "mkdir -p /tools/postgresql/postgresql-18 && ln -s /usr/lib/postgresql/18/bin /tools/postgresql/postgresql-18/bin && exec sleep infinity",
    );
    docker("cp", path.join(binaries, "runner"), `${runner}:/usr/local/bin/fastploy-backup-runner`);
}

/** The source PostgreSQL ready, and taking replication connections from the network. */
async function sourceReady({ source }) {
    for (let attempt = 0; ; attempt++) {
        if (
            spawnSync("docker", ["exec", source, "pg_isready", "-h", "127.0.0.1", "-U", "app", "-d", "app"]).status ===
            0
        )
            break;
        if (attempt > 120) throw new Error("PostgreSQL did not start.");
        await sleep(1000);
    }
    await sleep(2000);
    sh(source, `echo "host replication all all scram-sha-256" >> "$PGDATA/pg_hba.conf"`);
    psql(source, "SELECT pg_reload_conf()");
}

/** The backups bucket in MinIO, once MinIO answers. */
async function createBucket({ storage, storageOf }) {
    const [, port] = docker("port", storage, "9000/tcp").split("\n")[0].split(":");
    const client = new S3Client({
        endpoint: `http://127.0.0.1:${port}`,
        region: storageOf.region,
        forcePathStyle: true,
        credentials: { accessKeyId: storageOf.accessKey, secretAccessKey: storageOf.secretKey },
    });
    for (let attempt = 0; ; attempt++) {
        try {
            await client.send(new CreateBucketCommand({ Bucket: storageOf.bucket }));
            break;
        } catch (error) {
            if (attempt > 60) throw error;
            await sleep(1000);
        }
    }
}

/** The WAL stream, as the Agent runs it: its spool, and its credential in a file. Answers its replication slot. */
async function startWalStream({ runner, source, policyId, prefix, storageOf, base }) {
    const credential = {
        bucket: storageOf.bucket,
        endpoint: storageOf.endpoint,
        region: storageOf.region,
        pathStyle: true,
        prefix: `${prefix}/wal/`,
        accessKeyId: storageOf.accessKey,
        secretAccessKey: storageOf.secretKey,
        sessionToken: "",
        expiresAt: null,
    };
    const streamSpec = {
        ...base,
        action: "WAL_STREAM",
        runId: "wal-stream",
        artifactId: policyId,
        objectKey: `${prefix}/wal`,
        wal: {
            slotName: `fp_wal_${policyId.replaceAll("-", "")}`,
            objectPrefix: `${prefix}/wal`,
            generation: 1,
            credentialFile: "/run/credential.json",
            uploadIntervalSeconds: 5,
        },
    };
    spawnSync("docker", ["exec", "-i", runner, "sh", "-c", "cat > /run/credential.json"], {
        input: JSON.stringify(credential),
    });
    spawnSync("docker", ["exec", "-i", runner, "sh", "-c", "cat > /run/stream.json"], {
        input: JSON.stringify(streamSpec),
    });
    sh(
        runner,
        "mkdir -p /wal/queue; setsid /usr/local/bin/fastploy-backup-runner --spec /run/stream.json --tools /tools > /tmp/stream.log 2>&1 & echo $! > /tmp/stream.pid",
    );
    const slot = streamSpec.wal.slotName;
    for (let attempt = 0; attempt < 60; attempt++) {
        if (psql(source, `SELECT active FROM pg_replication_slots WHERE slot_name = '${slot}'`) === "t") return slot;
        if (sh(runner, 'kill -0 "$(cat /tmp/stream.pid)" 2>/dev/null || echo stopped') === "stopped")
            throw new Error("The WAL stream stopped before replication started.");
        await sleep(1000);
    }
    throw new Error("The WAL stream did not start replicating within one minute.");
}

/** The full base backup, taken while the WAL streams: its result, artifact and object key, and how long it took. */
function takeBaseBackup({ runner, prefix, storageOf, base }, walSlotName) {
    console.log("Taking the full base backup...");
    const fullId = randomUUID();
    const fullKey = `${prefix}/${fullId}/artifact.data`;
    const backupStarted = Date.now();
    const full = runRunner(runner, {
        ...base,
        action: "PHYSICAL_BACKUP",
        runId: fullId,
        artifactId: fullId,
        objectKey: fullKey,
        storage: storageOf,
        physical: {
            type: "FULL",
            slotName: "fp_base_benchmark",
            walSlotName,
            manifestObjectKey: `${fullKey}.pg-manifest`,
        },
    });
    if (full.status !== "COMPLETED") throw new Error(`The base backup failed: ${JSON.stringify(full)}`);
    return { full, fullId, fullKey, backupMs: Date.now() - backupStarted };
}

/** pgbench writes for about a minute, then the Server is lost at once; answers the source's last transaction time. */
async function writeThenLoseServer({ source, runner }) {
    console.log("Writing with pgbench for a minute, then losing the Server...");
    sh(source, "pgbench -c 4 -j 2 -T 60 -U app app > /tmp/pgbench.log 2>&1 &");
    await sleep(55_000 + Math.floor(Math.random() * 5_000));
    sh(runner, "kill -9 -$(cat /tmp/stream.pid)");
    await sleep(6_000);
    return psql(source, `SELECT ${ISO("max(mtime)")} FROM pgbench_history`);
}

/** The base backup and the WAL after it restored into a new folder, as a restore's task does into a new Volume. */
function restoreToEnd({ runner, prefix, storageOf, base }, { full, fullId, fullKey }) {
    console.log("Restoring to the end of the WAL...");
    sh(runner, "rm -rf /fastploy/volume && mkdir -p /fastploy/volume");
    const restoreId = randomUUID();
    const restoreStarted = Date.now();
    const restored = runRunner(runner, {
        ...base,
        action: "PHYSICAL_RESTORE",
        runId: restoreId,
        artifactId: fullId,
        objectKey: fullKey,
        storage: storageOf,
        volume: { path: "/fastploy/volume" },
        physicalRestore: {
            includeWal: true,
            walObjectPrefix: `${prefix}/wal/1`,
            ownerUid: 70,
            ownerGid: 70,
            artifacts: [
                {
                    type: "FULL",
                    artifactId: fullId,
                    objectKey: fullKey,
                    manifestObjectKey: `${fullKey}.pg-manifest`,
                    codec: "ZSTD",
                    timelineId: full.timelineId,
                    walEnd: full.walEnd,
                    completedAt: full.completedAt,
                },
            ],
        },
    });
    const restoreMs = Date.now() - restoreStarted;
    if (restored.status !== "COMPLETED") throw new Error(`The restore failed: ${JSON.stringify(restored)}`);
    return { restored, restoreMs };
}

/** The restored database started, its last transaction, and both databases' rows up to it. */
function compareRestored({ runner, source }) {
    sh(
        runner,
        'mkdir -p /tmp/restored && chown 70:70 /tmp/restored && setpriv --reuid=70 --regid=70 --clear-groups /usr/lib/postgresql/18/bin/pg_ctl -D /fastploy/volume/data -l /tmp/restored/log -o "-c listen_addresses= -c unix_socket_directories=/tmp/restored" -w -t 600 start',
    );
    const connection = "-h /tmp/restored -U app -d app";
    const restoredLastAt = psql(runner, `SELECT ${ISO("max(mtime)")} FROM pgbench_history`, connection);
    if (!restoredLastAt) throw new Error("The restore recovered no pgbench transactions after the base backup.");
    const bound = restoredLastAt;
    return {
        restoredLastAt,
        restoredDigest: psql(runner, DIGEST(bound), connection),
        sourceDigest: psql(source, DIGEST(bound)),
    };
}

export async function measure(options) {
    const sizeGiB = Number(options.size ?? 10);
    const scale = Math.max(1, Math.round((sizeGiB * 1024) / MIB_PER_SCALE));
    const bench = setUp();
    try {
        buildRunner(bench);
        startContainers(bench);
        await sourceReady(bench);
        await createBucket(bench);

        console.log(`Filling the database: pgbench scale ${scale}...`);
        sh(bench.source, `pgbench -i -q -s ${scale} -U app app 2>&1 | tail -1`);
        const databaseBytes = Number(psql(bench.source, "SELECT pg_database_size('app')"));

        const backup = takeBaseBackup(bench, await startWalStream(bench));
        const sourceLastAt = await writeThenLoseServer(bench);
        const { restored, restoreMs } = restoreToEnd(bench, backup);
        const metrics = metricsOf({ databaseBytes, restoreMs, sourceLastAt, ...compareRestored(bench) });
        return {
            metrics,
            details: [
                `Database: ${(databaseBytes / 1024 ** 3).toFixed(2)} GiB (pgbench scale ${scale}); restored ${(restored.restoredSizeBytes / 1024 ** 3).toFixed(2)} GiB.`,
                `Full base backup: ${(backup.backupMs / 60_000).toFixed(1)} min, ${(backup.full.storedBytes / 1024 ** 3).toFixed(2)} GiB stored.`,
                `Restore to the end of the WAL, a minute of pgbench after the base backup: ${(restoreMs / 60_000).toFixed(1)} min, replayed to ${restored.recoveredLsn}.`,
                `This machine: ${os.cpus().length} CPUs, ${(os.totalmem() / 1024 ** 3).toFixed(0)} GiB; Docker on the same disk as MinIO.`,
            ],
        };
    } finally {
        spawnSync("docker", ["rm", "-f", bench.storage, bench.source, bench.runner]);
        spawnSync("docker", ["network", "rm", bench.network]);
        rmSync(bench.binaries, { recursive: true, force: true });
    }
}

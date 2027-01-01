import type { Prisma } from "@prisma/client";
import {
    BACKUP_ENGINE_BY_APP_TYPE,
    type BackupDatabaseEngine,
    DEFAULT_VOLUME_TEST_RESTORE_SCHEDULE,
} from "@/shared/model/backup-policy-edit.model";
import { databaseEngineLabel } from "@/shared/model/database-engine.model";
import { ServiceException } from "@/shared/model/service.exception.model";
import { scopingOf } from "@/shared/utils/storage-scoping.utils";
import { APP_HOLDS_DATA } from "../apps/app-data.utils";
import { mayHoldBucketKey } from "../compute/compute-storage.utils";

export const DEFAULT_DATABASE_BACKUP = { schedule: "0 3 * * *", retentionCount: 7 };
/**
 * An hour after the daily one, so the two don't read the database at once. The daily ones reach further back, so it
 * keeps few days of changes and leaves them the room in Fastploy Backups.
 */
export const DEFAULT_CONTINUOUS_BACKUP = {
    schedule: "0 4 * * *",
    retentionDays: 3,
    testRestoreSchedule: "30 5 * * 0",
};
export const DEFAULT_VOLUME_BACKUP = {
    schedule: "30 3 * * *",
    retentionDays: 7,
    testRestoreSchedule: DEFAULT_VOLUME_TEST_RESTORE_SCHEDULE,
};

/**
 * Schedules with something to back up: a database that never reached a Server, as one added on the canvas and not
 * deployed yet, holds nothing, nor does a Volume never placed on one.
 */
export const SCHEDULE_HOLDS_DATA = {
    OR: [
        { kind: { not: "VOLUME" }, app: APP_HOLDS_DATA },
        { kind: "VOLUME", volume: { serverId: { not: null } } },
    ],
} satisfies Prisma.BackupPolicyWhereInput;

/** Only a database Backup reads the running App. A Volume Backup reads its snapshot. */
export function databaseStopped(policy: { kind: string; app?: { desiredState: string } | null }) {
    return policy.kind !== "VOLUME" && policy.app?.desiredState === "STOPPED";
}

export const STOPPED_DATABASE_SCHEDULE = {
    kind: { not: "VOLUME" },
    app: { desiredState: "STOPPED" },
} satisfies Prisma.BackupPolicyWhereInput;

/** A Volume snapshot and a Test restore can finish independently. A database Backup still needs its source. */
export async function assertNoDatabaseBackup(tx: Prisma.TransactionClient, appIds: string[]) {
    const open = await tx.backupRun.findFirst({
        where: { policy: { appId: { in: appIds }, kind: { not: "VOLUME" } }, status: { in: ["PENDING", "RUNNING"] } },
        select: { id: true },
    });
    if (open)
        throw new ServiceException(
            "A database Backup is in progress. Wait for it to finish or cancel it on the Backups page before stopping the database.",
        );
}

export const NOTHING_TO_BACK_UP = "This database has not run yet, so it holds nothing to back up. Deploy it first.";

/** A new WAL generation started since, and only that one's Backups restore to the latest data. */
export const OLDER_GENERATION =
    "The database's data was replaced, or some of its WAL was lost, after this Backup, so it can't restore the latest data.";
export const PAUSED_BACKUPS = "Continuous backups of this database are paused, so its latest data isn't in them.";

/** From 17 on, PostgreSQL takes the incremental Backups that continuous Backups are made of. */
export const CONTINUOUS_POSTGRES_MAJORS = [17, 18, 19];

type BackupPolicyKind = "DATABASE_LOGICAL" | "POSTGRES_PHYSICAL" | "VOLUME";

const officialTagVariants: Record<BackupDatabaseEngine, RegExp> = {
    POSTGRESQL: /^(?:alpine(?:\d+(?:\.\d+)?)?|bullseye|bookworm|trixie)$/,
    MYSQL: /^(?:oraclelinux\d*|debian)$/,
    MARIADB: /^(?:jammy|noble|ubi\d*)$/,
    MONGODB: /^(?:focal|jammy|noble|windowsservercore-ltsc\d+)$/,
    CLICKHOUSE: /^(?:alpine|jammy|noble|distroless)$/,
};

const officialRepositories: Record<BackupDatabaseEngine, string[]> = {
    POSTGRESQL: ["postgres", "ghcr.io/fastploy/postgres"],
    MYSQL: ["mysql"],
    MARIADB: ["mariadb"],
    MONGODB: ["mongo"],
    CLICKHOUSE: ["clickhouse/clickhouse-server", "clickhouse"],
};

const EXAMPLE_IMAGES: Record<BackupDatabaseEngine, string> = {
    POSTGRESQL: "postgres:17",
    MYSQL: "mysql:8.4",
    MARIADB: "mariadb:11",
    MONGODB: "mongo:8",
    CLICKHOUSE: "clickhouse/clickhouse-server:25.8",
};

const engineName = (engine: BackupDatabaseEngine) => databaseEngineLabel(engine === "POSTGRESQL" ? "POSTGRES" : engine);

const inRange = (value: number, minimum: number, maximum: number) => value >= minimum && value <= maximum;

/** As backup-runner/internal/engine/plan.go selects them: a schedule for any other version would fail every Backup. */
const SUPPORTED_VERSIONS: Record<
    BackupDatabaseEngine,
    { supports: (major: number, minor: number) => boolean; versions: string }
> = {
    POSTGRESQL: { supports: (major) => inRange(major, 12, 19), versions: "12 to 19" },
    // MySQL's clients are per series: 8.1 to 8.3 were short-lived innovation releases that none of them covers.
    MYSQL: {
        supports: (major, minor) =>
            (major === 5 && minor === 7) || (major === 8 && [0, 4].includes(minor)) || [9, 26].includes(major),
        versions: "5.7, 8.0, 8.4, 9 or 26",
    },
    MARIADB: { supports: (major) => inRange(major, 5, 13), versions: "5 to 13" },
    MONGODB: { supports: (major) => inRange(major, 4, 9), versions: "4 to 9" },
    // Versions are years; the backup client uses ClickHouse's HTTP interface, which new years keep.
    CLICKHOUSE: { supports: (major) => major >= 24, versions: "24 or newer" },
};

class BackupPolicyUtils {
    databaseSource(
        appType: string,
        image: string | null | undefined,
    ): { engine: BackupDatabaseEngine; version: string } {
        const engine = this.engine(appType);
        const tag = this.imageTag(image, engine);
        // ClickHouse versions have four numbers, such as 26.8.14.3.
        const match = tag?.match(/^(\d+(?:\.\d+)?)(?:\.\d+){0,2}(?:-([a-z][a-z0-9.-]*))?$/);
        if (!match || (match[2] && !officialTagVariants[engine].test(match[2]))) {
            throw new ServiceException(
                `Backups need a pinned version, like ${EXAMPLE_IMAGES[engine]}. Change the image tag.`,
            );
        }
        const version = match[1];
        this.assertVersionSupported(engine, version);
        return { engine, version };
    }

    /** An older server may not read a Backup of a newer one. */
    assertRestorableInto(engine: BackupDatabaseEngine, sourceVersion: string | null, targetVersion: string): void {
        if (!sourceVersion) return;
        const parts = (version: string) => version.split(".").map(Number);
        const [sourceMajor, sourceMinor] = parts(sourceVersion);
        const [targetMajor, targetMinor] = parts(targetVersion);
        // PostgreSQL's minor releases share a format; a MySQL, MariaDB, MongoDB or ClickHouse series may not.
        const olderSeries =
            engine !== "POSTGRESQL" &&
            sourceMinor !== undefined &&
            targetMinor !== undefined &&
            targetMinor < sourceMinor;
        if (targetMajor > sourceMajor || (targetMajor === sourceMajor && !olderSeries)) return;
        const name = engineName(engine);
        throw new ServiceException(
            `This Backup is from ${name} ${sourceVersion} and restores into ${name} ${sourceVersion} or newer, not ${targetVersion}.`,
        );
    }

    assertKindSupported(kind: BackupPolicyKind, engine?: BackupDatabaseEngine, version?: string): void {
        if (kind === "VOLUME") return;
        if (!engine || !version) throw new ServiceException("Select a supported database App.");
        if (kind === "POSTGRES_PHYSICAL") {
            const major = Number.parseInt(version, 10);
            if (engine !== "POSTGRESQL" || !CONTINUOUS_POSTGRES_MAJORS.includes(major)) {
                throw new ServiceException("Continuous Backups need PostgreSQL 17, 18 or 19.");
            }
        }
    }

    /**
     * A bucket key reaches and deletes every Backup in its bucket, so only a Production App backs up to it or restores
     * from it.
     */
    assertMayHoldStorageKey(
        storage: { name: string; managed: boolean; endpoint: string; roleArn: string | null },
        app: { previewSourceAppId?: string | null; environment: { type: string } },
    ): void {
        if (storage.managed || scopingOf(storage) !== "KEY" || mayHoldBucketKey(app)) return;
        throw new ServiceException(
            `The key of ${storage.name} reaches its whole bucket, so only Production Environments back up to it and restore from it. Name a role on the Storage Connection to use it here.`,
        );
    }

    objectKey(organizationId: string, policyId: string, runId: string): string {
        return `organizations/${organizationId}/backup-policies/${policyId}/runs/${runId}/artifact.data`;
    }

    walPrefix(organizationId: string, policyId: string): string {
        return `organizations/${organizationId}/backup-policies/${policyId}/runs/wal`;
    }

    private engine(appType: string): BackupDatabaseEngine {
        const engine = BACKUP_ENGINE_BY_APP_TYPE[appType];
        if (!engine) throw new ServiceException("This App doesn't support database Backups.");
        return engine;
    }

    private imageTag(image: string | null | undefined, engine: BackupDatabaseEngine): string | undefined {
        const withoutDigest = image?.split("@", 1)[0];
        const repository = withoutDigest
            ?.replace(/:[^/]*$/, "")
            .replace(/^(?:docker\.io|index\.docker\.io|registry-1\.docker\.io)\//, "")
            .replace(/^library\//, "");
        if (!repository || !officialRepositories[engine].includes(repository)) {
            throw new ServiceException(
                `Backups need the official ${engineName(engine)} image with a pinned version, like ${EXAMPLE_IMAGES[engine]}.`,
            );
        }
        const lastSegment = withoutDigest?.slice((withoutDigest.lastIndexOf("/") ?? -1) + 1);
        const colon = lastSegment?.lastIndexOf(":") ?? -1;
        return colon >= 0 ? lastSegment?.slice(colon + 1) : undefined;
    }

    private assertVersionSupported(engine: BackupDatabaseEngine, version: string): void {
        const [major, minor = 0] = version.split(".").map(Number);
        const { supports, versions } = SUPPORTED_VERSIONS[engine];
        if (!supports(major, minor)) {
            const name = engineName(engine);
            throw new ServiceException(`${name} ${version} is not supported for Backups. Use ${name} ${versions}.`);
        }
    }
}

const backupPolicyUtils = new BackupPolicyUtils();
export default backupPolicyUtils;

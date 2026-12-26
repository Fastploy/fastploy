import type { App } from "@prisma/client";
import { databaseEngineLabel } from "@/shared/model/database-engine.model";
import { ServiceException } from "@/shared/model/service.exception.model";
import {
    isPostgresMajor,
    nextPostgresMajor,
    type PostgresMajor,
    postgresVersion,
} from "@/shared/postgres/postgres-catalog";
import { databaseTemplates } from "@/shared/templates/all.templates";
import { databaseReleaseOf, nextDatabaseRelease } from "@/shared/templates/database-versions";
import backupPolicyUtils from "../backups/backup-policy.utils";
import { isManagedPostgresImage, postgresBaseImage } from "./postgres-images";
import { DEFAULT_PGDATA } from "./postgres-upgrade.utils";

type VersionedApp = Pick<App, "appType" | "postgresMajor" | "containerImageSource">;

/** `image` is null for PostgreSQL, whose image follows its major. */
type Version = { version: string; image: string | null };

type DatabaseVersions = Version & {
    /** What it runs, such as 18.7 of PostgreSQL 18. */
    release: string;
    next?: Version & { release: string };
    newest: boolean;
};

const templateOf = (appType: string) =>
    databaseTemplates.find(({ templates }) => templates[0]?.appModel.appType === appType);

function offeredMajor(major: PostgresMajor) {
    const next = nextPostgresMajor(major);
    if (!next) return undefined;
    try {
        postgresBaseImage(next);
        return next;
    } catch {
        return undefined;
    }
}

function postgresVersions(app: VersionedApp): DatabaseVersions | undefined {
    const major = app.postgresMajor;
    if (!isPostgresMajor(major)) return undefined;
    const next = isManagedPostgresImage(app.containerImageSource) ? offeredMajor(major) : undefined;
    return {
        version: String(major),
        image: null,
        release: postgresVersion(major),
        next: next && { version: String(next), image: null, release: postgresVersion(next) },
        newest: !nextPostgresMajor(major),
    };
}

/** What the database runs and may move to, or undefined when its image does not say which release it is. */
export function versionsOf(app: VersionedApp): DatabaseVersions | undefined {
    if (app.appType === "POSTGRES") return postgresVersions(app);
    const template = templateOf(app.appType);
    const release = databaseReleaseOf(app.containerImageSource);
    if (!template || !release) return undefined;
    const next = nextDatabaseRelease(template, app.containerImageSource);
    return {
        version: release,
        image: app.containerImageSource,
        release,
        next: next && { version: next.release, ...next },
        newest: release === template.versions?.[0]?.release,
    };
}

/** The move to `version`, refused unless it is the one offered. */
export function moveTo(app: VersionedApp, version: string) {
    const engine = databaseEngineLabel(app.appType);
    const versions = versionsOf(app);
    if (versions?.newest)
        throw new ServiceException(`${engine} ${versions.version} is the newest version Fastploy runs.`);
    if (!versions?.next)
        throw new ServiceException(`Fastploy has no ${engine} version to move this database's image to in place.`);
    if (version !== versions.next.version)
        throw new ServiceException(`This database upgrades to ${engine} ${versions.next.version} next.`);
    return { from: versions, to: versions.next };
}

/** Where the engine keeps its data, which must be on the database's own Volume. */
export const dataPathOf = (appType: string, variables: Record<string, string>) =>
    appType === "POSTGRES"
        ? variables.PGDATA || DEFAULT_PGDATA
        : (templateOf(appType)?.templates[0]?.appVolumes[0]?.containerMountPath ?? "/data");

/** The version Backup schedules keep; undefined for Redis, which only Volume Backups back up. */
export const backupVersionOf = (appType: string, { version, image }: Version) =>
    appType === "REDIS"
        ? undefined
        : backupPolicyUtils.databaseSource(appType, image ?? postgresBaseImage(Number(version))).version;

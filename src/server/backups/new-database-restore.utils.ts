import { BACKUP_ENGINE_BY_APP_TYPE, type BackupDatabaseEngine } from "@/shared/model/backup-policy-edit.model";
import { ServiceException } from "@/shared/model/service.exception.model";
import { POSTGRES_MAJORS, type PostgresMajor, postgresVersion } from "@/shared/postgres/postgres-catalog";
import { databaseTemplates } from "@/shared/templates/all.templates";
import { findDatabaseVersion } from "@/shared/templates/database-versions";
import backupPolicyUtils from "./backup-policy.utils";

/** How long a restore into a new database waits for that database's first Deployment to run. */
export const NEW_DATABASE_DEPLOY_WITHIN_MS = 60 * 60_000;

/**
 * The database a Backup restores into when Fastploy adds it: its engine's template, and for PostgreSQL the Backup's
 * own major or the next one Fastploy runs. Other engines run the Backup's own version where Fastploy offers it, so a
 * restore never upgrades its data by itself, and else the recommended one, which the Backup must not be newer than.
 */
export function newDatabasePlan(engine: BackupDatabaseEngine, sourceVersion: string | null) {
    const appType = Object.keys(BACKUP_ENGINE_BY_APP_TYPE).find((type) => BACKUP_ENGINE_BY_APP_TYPE[type] === engine);
    const template = databaseTemplates.find(({ templates }) => templates[0]?.appModel.appType === appType);
    if (!appType || !template) throw new ServiceException("Fastploy can't add a database of this type.");
    if (engine === "POSTGRESQL") {
        const major = postgresMajorFor(sourceVersion);
        backupPolicyUtils.assertRestorableInto(engine, sourceVersion, major ? postgresVersion(major) : "");
        return { appType, version: major?.toString() };
    }
    const offered = sourceVersion ? findDatabaseVersion(template, sourceVersion) : undefined;
    const image = offered?.image ?? templateImage(template.templates[0]?.inputSettings);
    backupPolicyUtils.assertRestorableInto(
        engine,
        sourceVersion,
        backupPolicyUtils.databaseSource(appType, image).version,
    );
    return { appType, version: offered?.value };
}

/** The first major Fastploy runs that reads the Backup; the newest when it names none. */
function postgresMajorFor(sourceVersion: string | null): PostgresMajor | undefined {
    const major = Number.parseInt(sourceVersion ?? "", 10);
    if (Number.isNaN(major)) return POSTGRES_MAJORS.at(-1);
    return POSTGRES_MAJORS.find((candidate) => candidate >= major) ?? POSTGRES_MAJORS.at(-1);
}

function templateImage(inputs: { key: string; value: unknown }[] = []) {
    const image = inputs.find(({ key }) => key === "containerImageSource")?.value;
    return typeof image === "string" ? image : undefined;
}

/** A name that says it is a copy; a second copy in one Environment gets a number, as any App does. */
export function restoredName(sourceName: string | undefined, chosen: string | undefined) {
    const name = chosen?.trim();
    if (name) return name;
    return `${sourceName ?? "database"}-restored`;
}

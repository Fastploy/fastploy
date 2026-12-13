import type { AppTemplateModel, DatabaseVersionOption } from "../model/app-template.model";
import type { DatabaseSize } from "../model/database-size.model";
import { DATABASE_SIZE_LIMITS } from "../model/database-size.model";
import { databaseEngines, megabytes } from "../model/fastploy-file.model";
import { defaultPostgresMajor, POSTGRES_VERSIONS } from "../postgres/postgres-catalog";
import { Constants } from "../utils/constants";

/** A version with the pinned image it runs; PostgreSQL's image follows its major when the App is created. */
type DatabaseVersion = DatabaseVersionOption & { image?: string };

/** The series a release belongs to: 8.4 of 8.4.13, 26.8 of 26.8.34.13. */
const seriesOf = (release: string) => release.split(".").slice(0, 2).join(".");

const appTypeOf = (template: AppTemplateModel) => template.templates[0]?.appModel.appType;

/** The versions a new database of this template chooses from, the recommended one first. */
export function databaseVersionsOf(template: AppTemplateModel): DatabaseVersion[] {
    if (appTypeOf(template) === "POSTGRES") {
        const recommended = defaultPostgresMajor();
        return [...POSTGRES_VERSIONS]
            .sort((a, b) => Number(b.major === recommended) - Number(a.major === recommended))
            .map(({ major, version }) => ({
                value: String(major),
                label: `PostgreSQL ${major}`,
                release: version,
                recommended: major === recommended,
            }));
    }
    return (template.versions ?? []).map(({ release, image }, index) => ({
        value: seriesOf(release),
        label: `${template.name} ${seriesOf(release)}`,
        release,
        recommended: index === 0,
        image,
    }));
}

/** The smallest Volume, in MB, a database of this template works in: PostgreSQL's keeps its WAL too. */
export function minimumVolumeSizeOf(template: AppTemplateModel): number {
    const engine = Object.values(databaseEngines).find(({ appType }) => appType === appTypeOf(template));
    return engine && "minimumVolume" in engine ? megabytes(engine.minimumVolume) : DATABASE_SIZE_LIMITS.volumeSize.min;
}

/** What a new database gets unless the person changes it: the template's reservation and data Volume. */
export function defaultDatabaseSize(template: AppTemplateModel): DatabaseSize {
    return {
        cpuReservation: template.reservation?.cpu ?? null,
        memoryReservation: template.reservation?.memory ?? null,
        volumeSize: template.templates[0]?.appVolumes[0]?.size ?? Constants.DEFAULT_DATABASE_VOLUME_MB,
    };
}

import type { AppTemplateModel, DatabaseVersionOption } from "../model/app-template.model";
import type { DatabaseSize } from "../model/database-size.model";
import { DATABASE_SIZE_LIMITS } from "../model/database-size.model";
import { defaultPostgresMajor, POSTGRES_VERSIONS } from "../postgres/postgres-catalog";
import { Constants } from "../utils/constants";
import { canonicalImage, parseImageReference } from "../utils/image-reference.utils";

/** A version with the pinned image it runs; PostgreSQL's image follows its major when the App is created. */
type DatabaseVersion = DatabaseVersionOption & { image?: string };

/** The series a release belongs to: 8.4 of 8.4.13, 26.8 of 26.8.77.10. */
const seriesOf = (release: string) => release.split(".").slice(0, 2).join(".");

const appTypeOf = (template: AppTemplateModel) => template.templates[0]?.appModel.appType;

const eitherVersion = new Intl.ListFormat("en", { type: "disjunction" });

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

/** Whether `written` names this version: its value (8.4), a release of it (8.4.13), or its major when that is all. */
const names = (version: DatabaseVersionOption, written: string, versions: DatabaseVersionOption[]) =>
    written === version.value ||
    written.startsWith(`${version.value}.`) ||
    (version.value.startsWith(`${written}.`) &&
        versions.filter(({ value }) => value.startsWith(`${written}.`)).length === 1);

/**
 * The version a dialog, the REST API, the CLI or fastploy.yaml names, such as 8.4, 8.4.13, or 9 for the one 9.x
 * series Fastploy runs.
 */
export function findDatabaseVersion(template: AppTemplateModel, written: string): DatabaseVersion | undefined {
    const versions = databaseVersionsOf(template);
    return versions.find((version) => names(version, written.trim(), versions));
}

const majorOf = (version: string) => version.split(".")[0];

/** The one offered version with this major, or undefined when none or several have it. */
function byMajor(template: AppTemplateModel, written: string) {
    const matching = databaseVersionsOf(template).filter(({ value }) => majorOf(value) === majorOf(written.trim()));
    return matching.length === 1 ? matching[0] : undefined;
}

/**
 * The version fastploy.yaml names: as any surface does, or by its major alone, so a file written for an earlier
 * series of that major (mysql@9.4) still reads once the template moves on.
 */
export function findFileVersion(template: AppTemplateModel, written: string): DatabaseVersion | undefined {
    return findDatabaseVersion(template, written) ?? byMajor(template, written);
}

/** How fastploy.yaml writes a version: its major (mysql@9), so a template moving to the next series keeps it valid. */
export function fileVersionText(template: AppTemplateModel, value: string): string {
    return byMajor(template, value) ? majorOf(value) : value;
}

/** What every surface says about a version the template does not offer: "Fastploy runs MySQL 9.7 or MySQL 8.4." */
export function versionRefusal(template: AppTemplateModel): string {
    const labels = databaseVersionsOf(template).map(({ label }) => label);
    return labels.length
        ? `Fastploy runs ${eitherVersion.format(labels)}.`
        : `${template.name} has no version to choose.`;
}

/**
 * The version a database's image runs, by its tag: 8.4 of `mysql:8.4.13@sha256:…` or of a later 8.4 release, or
 * undefined for a series Fastploy does not offer.
 */
function databaseVersionOfImage(template: AppTemplateModel, image: string | null | undefined) {
    const tag = parseImageReference(image ?? "")?.tag?.match(/^\d+(?:\.\d+)*/)?.[0];
    return tag ? findDatabaseVersion(template, tag) : undefined;
}

/** A release in full, such as 9.7.4 or 8.10.2-alpine: a shorter tag moves, so it does not say what runs. */
const FULL_RELEASE = /^(\d+(?:\.\d+){2,3})(-[a-z][\w.-]*)?$/;

const releaseOf = (image: string | null | undefined) => {
    const reference = parseImageReference(canonicalImage(image ?? ""));
    const [, release, variant = ""] = reference?.tag?.match(FULL_RELEASE) ?? [];
    return reference && release ? { repository: reference.repository, release, variant } : undefined;
};

const byNumber = new Intl.Collator("en", { numeric: true });

/** The release an image runs, by its tag, or undefined when the tag does not say. */
export const databaseReleaseOf = (image: string | null | undefined) => releaseOf(image)?.release;

type DatabaseRelease = { release: string; image: string };

/**
 * The release a database on this image moves to next in place: the one offered of its own series when that is newer,
 * else one that takes over its series. Undefined for an image of another repository or variant than the template's,
 * whose files or user may differ, and for a tag that does not say its release.
 */
export function nextDatabaseRelease(
    template: AppTemplateModel,
    image: string | null | undefined,
): DatabaseRelease | undefined {
    const running = releaseOf(image);
    if (!running) return undefined;
    const series = seriesOf(running.release);
    const offered = (template.versions ?? []).filter((version) => {
        const same = releaseOf(version.image);
        return same?.repository === running.repository && same.variant === running.variant;
    });
    const newer = offered.find(
        ({ release }) => seriesOf(release) === series && byNumber.compare(release, running.release) > 0,
    );
    const next = newer ?? offered.find(({ updatesFrom }) => updatesFrom?.includes(series));
    return next && { release: next.release, image: next.image };
}

/** The version a stored database runs: PostgreSQL by its major, any other by its image's tag. */
export function databaseVersionOfApp(
    template: AppTemplateModel,
    app: { postgresMajor: number | null; containerImageSource: string | null },
) {
    if (appTypeOf(template) !== "POSTGRES") return databaseVersionOfImage(template, app.containerImageSource);
    return app.postgresMajor ? findDatabaseVersion(template, String(app.postgresMajor)) : undefined;
}

/** The smallest Volume, in MB, a database of this template works in. */
export function minimumVolumeSizeOf(template: AppTemplateModel): number {
    return template.minimumVolumeSize ?? DATABASE_SIZE_LIMITS.volumeSize.min;
}

/** What a new database gets unless the person changes it: the template's reservation and data Volume. */
export function defaultDatabaseSize(template: AppTemplateModel): DatabaseSize {
    return {
        cpuReservation: template.reservation?.cpu ?? null,
        memoryReservation: template.reservation?.memory ?? null,
        volumeSize: template.templates[0]?.appVolumes[0]?.size ?? Constants.DEFAULT_DATABASE_VOLUME_MB,
    };
}

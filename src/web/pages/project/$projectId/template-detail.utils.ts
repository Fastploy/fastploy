import type { DatabaseVersionOption, TemplateOption } from "@/shared/model/app-template.model";

const eitherVersion = new Intl.ListFormat("en", { type: "disjunction" });

/** "Version 18 or 19 · Relational SQL database", the New menu's line under a database's name. */
export function templateDetail({ versions, description }: TemplateOption) {
    return versions.length
        ? `Version ${eitherVersion.format(versions.map(({ value }) => value))} · ${description}`
        : description;
}

/** Orders series by their numbers, so 8.10 comes after 8.4 and 19 after 18. */
function compareSeries(a: string, b: string) {
    const [aMajor = 0, aMinor = 0] = a.split(".").map(Number);
    const [bMajor = 0, bMinor = 0] = b.split(".").map(Number);
    return aMajor - bMajor || aMinor - bMinor;
}

/** The version a new database starts on: the recommended one, else the first. */
export function recommendedVersion({ versions }: TemplateOption) {
    return (versions.find(({ recommended }) => recommended) ?? versions[0])?.value;
}

/**
 * A version as the database step lists it, with the release it runs and whether it is the newest or the recommended
 * one: "PostgreSQL 19 · 19.0 · newest", "PostgreSQL 18 · 18.7 · recommended".
 */
export function versionLabel(version: DatabaseVersionOption, versions: DatabaseVersionOption[]) {
    const newest = versions.length > 1 && versions.every(({ value }) => compareSeries(version.value, value) >= 0);
    const tags = [newest && "newest", version.recommended && "recommended"].filter(Boolean);
    const label = `${version.label} · ${version.release}`;
    return tags.length ? `${label} · ${tags.join(", ")}` : label;
}

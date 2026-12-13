import * as z from "zod";
import type { DatabaseVersionOption, TemplateOption } from "@/shared/model/app-template.model";
import { DATABASE_SIZE_LIMITS, databaseSizeZodModel } from "@/shared/model/database-size.model";
import { formatMegabytes } from "@/web/components/custom/resource-inputs.utils";

/** The setup step's form for one database: a version it offers and a Volume no smaller than its engine needs. */
export function databaseSetupSchema({ name, versions, minimumVolumeSize }: TemplateOption) {
    const offered = versions.map(({ value }) => value);
    return databaseSizeZodModel.extend({
        version: z.string().refine((value) => offered.includes(value), "Choose a version."),
        volumeSize: z
            .number()
            .int()
            .min(minimumVolumeSize, `A ${name} Volume needs at least ${formatMegabytes(minimumVolumeSize)}.`)
            .max(DATABASE_SIZE_LIMITS.volumeSize.max, "A Volume holds at most 16 TB."),
    });
}

export type DatabaseSetup = z.infer<ReturnType<typeof databaseSetupSchema>>;

/** What the step starts with, so adding the recommended database at its usual size is one press of Enter. */
export function databaseSetupDefaults({ versions, size }: TemplateOption): DatabaseSetup {
    return { version: versions[0]?.value ?? "", ...size };
}

/** Orders series by their numbers, so 8.10 comes after 8.4. */
function compareSeries(a: string, b: string) {
    const [aMajor = 0, aMinor = 0] = a.split(".").map(Number);
    const [bMajor = 0, bMinor = 0] = b.split(".").map(Number);
    return aMajor - bMajor || aMinor - bMinor;
}

/**
 * The release a version runs and why to pick it: "Runs 8.4.13", or "Runs 18.7, recommended". A version newer than
 * the recommended one, as PostgreSQL's newest major, is still waiting for its first fixes.
 */
export function versionDetail(version: DatabaseVersionOption, versions: DatabaseVersionOption[]) {
    if (version.recommended) return `Runs ${version.release}, recommended`;
    const recommended = versions.find((candidate) => candidate.recommended);
    const newer = recommended && compareSeries(version.value, recommended.value) > 0;
    return newer ? `Runs ${version.release}, newest; its first fixes are still to come` : `Runs ${version.release}`;
}

const eitherVersion = new Intl.ListFormat("en", { type: "disjunction" });

/** "Version 9.7 or 8.4 · Relational SQL database", the New menu's line under a database's name. */
export const templateDetail = ({ versions, description }: TemplateOption) =>
    versions.length
        ? `Version ${eitherVersion.format(versions.map(({ value }) => value))} · ${description}`
        : description;

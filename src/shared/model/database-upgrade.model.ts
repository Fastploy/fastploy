import * as z from "zod";

/**
 * A database's version, as its Version row shows it: the release it runs, the one it can move to in place, its latest
 * upgrade or Undo with where it is, and until when Undo is possible.
 */
export const databaseUpgradeStatusZodModel = z
    .object({
        version: z.string(),
        /** `version` is what the upgrade asks for, PostgreSQL's major; `release` what the database runs after it. */
        next: z.object({ version: z.string(), release: z.string() }).nullable(),
        /** Why it can't move to `next` now. */
        blocked: z.string().nullable(),
        /** It runs the newest version Fastploy offers. */
        newest: z.boolean(),
        latest: z
            .object({
                id: z.string(),
                kind: z.enum(["UPGRADE", "UNDO"]),
                fromVersion: z.string(),
                toVersion: z.string(),
                status: z.enum(["RUNNING", "COMPLETED", "FAILED"]),
                /** SWAPPED once it completed. */
                phase: z.enum(["STOPPING", "SAVING", "CLONING", "UPGRADING", "STARTING", "SWAPPED"]),
                error: z.string().nullable(),
                createdAt: z.date(),
                finishedAt: z.date().nullable(),
            })
            .nullable(),
        undo: z.object({ version: z.string(), until: z.date() }).nullable(),
    })
    .nullable();
export type DatabaseUpgradeStatus = z.infer<typeof databaseUpgradeStatusZodModel>;

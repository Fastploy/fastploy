import * as z from "zod";

/**
 * One saved change an App's running Deployment does not have yet, as the deploy bar's Review and
 * `GET /apps/:appId/changes` list it. Values that may be secret, such as a variable's, are never included: the change
 * names what changed only.
 */
export const stagedChangeZodModel = z.object({
    /** Stable within the App, such as `setting:cpuLimit`, `variable:API_URL` or `port:3000/TCP`. */
    key: z.string(),
    label: z.string(),
    kind: z.enum(["added", "changed", "removed"]),
    /** What the running Deployment has and what the next deploy brings, when they can be shown. */
    before: z.string().optional(),
    after: z.string().optional(),
    /** Discard puts back what the running Deployment has, through the same checks as saving it by hand. */
    discardable: z.boolean(),
    /** Discarding deletes something added since, such as a Volume, so people are asked first. */
    destructive: z.boolean(),
});

export type StagedChange = z.infer<typeof stagedChangeZodModel>;

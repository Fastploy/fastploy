import * as z from "zod";

/**
 * What applying fastploy.yaml to one Environment would do, per service. The CLI prints it, the dashboard
 * shows it, and the pull request check summarizes it. Variable values never appear, only names.
 */
export const servicePlanZodModel = z.object({
    service: z.string(),
    /**
     * create: a new App. update: the listed changes. unchanged. orphaned: an App the file created before
     * and no longer lists; it keeps running. blocked: a change Fastploy refuses, with the reason.
     */
    action: z.enum(["create", "update", "unchanged", "orphaned", "blocked"]),
    changes: z.array(z.string()),
    reason: z.string().optional(),
    /** An orphaned service with Volumes or a database; deleting it deletes data. */
    hasData: z.boolean().optional(),
    /** Every change applies to the running service, such as a database's backups, pooler or extensions; it does not deploy again. */
    live: z.boolean().optional(),
    /**
     * A service with `image`: the file's value, and the reference it runs once applied. They differ while it
     * runs a tag CI deployed, which it keeps until the file's value changes.
     */
    image: z.object({ file: z.string(), deploys: z.string() }).optional(),
    /** The only change is the image's tag or digest, as CI deploys it; it needs no review. */
    tagOnly: z.boolean().optional(),
    /** Something to know that does not stop the plan, such as an image registry Fastploy could not reach to check. */
    warning: z.string().optional(),
    /**
     * A service with an image: which Registry connection pulls it, as "pulled with Registry connection X (best
     * match)", or that a public image needs none.
     */
    pull: z.string().optional(),
    /**
     * A service built from the repository that keeps running an earlier commit: the folders its build reads
     * ("." is the repository's root) are the same at the plan's commit, so building it again would build the same.
     */
    runs: z.object({ commit: z.string(), folders: z.array(z.string()) }).optional(),
});
export type ServicePlan = z.infer<typeof servicePlanZodModel>;

const fileIssueZodModel = z.object({
    message: z.string(),
    path: z.string(),
    line: z.number().optional(),
    column: z.number().optional(),
});

export const filePlanZodModel = z.object({
    id: z.string(),
    stackId: z.string(),
    environmentId: z.string(),
    /** The commit the file came from, when it came from GitHub. */
    commitSha: z.string().nullable(),
    /** INVALID when the file has issues; nothing can be applied then. */
    status: z.enum(["READY", "INVALID"]),
    issues: z.array(fileIssueZodModel),
    services: z.array(servicePlanZodModel),
    /** Secret names services list that have no value yet, and where to set them. */
    missingSecrets: z.array(z.object({ service: z.string(), names: z.array(z.string()) })),
    secretSource: z.enum(["vault", "fastploy"]),
    createdAt: z.date(),
});
export type FilePlan = z.infer<typeof filePlanZodModel>;

export function planHasChanges(plan: Pick<FilePlan, "services">) {
    return plan.services.some(({ action }) => action !== "unchanged");
}

/** Whether a person should confirm the plan: it changes more than the tags of images. */
export function planNeedsReview(plan: Pick<FilePlan, "services">) {
    return plan.services.some(({ action, tagOnly }) => action !== "unchanged" && !tagOnly);
}

/** A plan applies without anyone's review: valid, nothing blocked, nothing deleted, no secret missing. */
export function planIsSafe(plan: Pick<FilePlan, "status" | "services" | "missingSecrets">) {
    return (
        plan.status === "READY" &&
        plan.missingSecrets.length === 0 &&
        !plan.services.some(({ action }) => action === "blocked")
    );
}

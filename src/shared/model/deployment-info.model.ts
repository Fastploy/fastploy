import * as z from "zod";
import { appBuildMethodZodModel } from "./app-source-info.model";

const deploymentStatusEnumZod = z.union([
    z.literal("UNKNOWN"),
    z.literal("BUILDING"),
    z.literal("ERROR"),
    z.literal("DEPLOYED"),
    z.literal("DEPLOYING"),
    z.literal("SHUTDOWN"),
    z.literal("SHUTTING_DOWN"),
    z.literal("PENDING"),
    z.literal("CANCELLED"),
    // An App's, while work on its Volume stopped it: a PostgreSQL upgrade, a Volume restore or move.
    z.literal("UPGRADING"),
    z.literal("RESTORING"),
    z.literal("MOVING"),
]);

/**
 * What started a Deployment: a deploy or redeploy from the dashboard, a rollback, a cancel that put the previous
 * version back, a push, an apply of fastploy.yaml, the CLI or REST API, the Deploy hook, a Zeeli Vault change, or
 * a saved setting that deploys at once.
 */
export const deploymentTriggerZodModel = z.enum([
    "deploy",
    "redeploy",
    "rollback",
    "cancel",
    "push",
    "file",
    "cli",
    "api",
    "deploy-hook",
    "vault",
    "settings",
]);
export type DeploymentTrigger = z.infer<typeof deploymentTriggerZodModel>;
/** A rollback, or a cancel that put the previous version back: both run an earlier Deployment's image again. */
export const runsEarlierDeployment = (trigger?: string | null) => trigger === "rollback" || trigger === "cancel";
/** The pending change that says an App's last deploy failed: deploying runs it again, nothing else changed. */
export const FAILED_DEPLOY_CHANGE = "Last deploy failed";
/** The pending change of an App no Deployment ran yet, even one whose deploys failed: all of it is new. */
export const NEW_APP_CHANGE = "New App";

/** Whether deploying with these pending changes changes what runs, rather than running the same again. */
export const changesWhatRuns = (changes: string[]) => changes.some((change) => change !== FAILED_DEPLOY_CHANGE);

/**
 * Whether deploying these pending changes keeps the commit a Git App runs: only its settings changed. A changed
 * source, a failed last deploy that a fix on the branch may mend, or settings with nothing to compare them with build
 * the branch's newest commit instead.
 */
export const keepsRunningCommit = (changes: string[]) =>
    changes.length > 0 &&
    !changes.includes("Source") &&
    !changes.includes(FAILED_DEPLOY_CHANGE) &&
    !changes.includes(NEW_APP_CHANGE);

/** What started a new Deployment and who: a person's name, or none for a push without a pusher or a webhook. */
export type DeploymentOrigin = { trigger: DeploymentTrigger; triggeredBy: string | null };

/**
 * Where a failed Deployment stopped: its build, pulling its image, its pre-deploy step, its rollout (the new
 * Replicas never became ready: they crashed or failed their health check), or its configuration, such as
 * variables it cannot have.
 */
export const deploymentStageZodModel = z.enum(["BUILD", "IMAGE", "PREDEPLOY", "ROLLOUT", "CONFIG"]);
export type DeploymentStage = z.infer<typeof deploymentStageZodModel>;
/** A stored stage, or null for none. */
export const deploymentStage = (value?: string | null) => deploymentStageZodModel.safeParse(value).data ?? null;

/**
 * A queued database's Deployment waits for its image's copy into the Compute's registry, as after a PostgreSQL update:
 * first, while the Compute's image storage frees space, then while the copy runs.
 */
export const imageCopyZodModel = z.enum(["WAITING_FOR_STORAGE", "COPYING"]);
export type ImageCopy = z.infer<typeof imageCopyZodModel>;

/** Undefined for a Deployment that waits for no copy. */
export function imageCopyOf(request: {
    status: string;
    imageCopyStartedAt: Date | null;
    imageStorageBusySince: Date | null;
}): ImageCopy | undefined {
    if (request.status !== "PENDING" || !request.imageCopyStartedAt) return undefined;
    return request.imageStorageBusySince ? "WAITING_FOR_STORAGE" : "COPYING";
}

export const deploymentInfoZodModel = z.object({
    rolloutId: z.string().optional(),
    buildJobName: z.string().optional(),
    createdAt: z.date(),
    status: deploymentStatusEnumZod,
    gitCommit: z.string().optional(),
    gitCommitMessage: z.string().optional(),
    deploymentId: z.string(),
    /** The image reference an image App's Deployment ran. */
    image: z.string().optional(),
    /** The digest that image's tag named when it deployed. */
    imageDigest: z.string().optional(),
    /** Why a failed Deployment failed, and how to fix it. */
    errorMessage: z.string().optional(),
    failedStage: deploymentStageZodModel.optional(),
    buildMethod: appBuildMethodZodModel.optional(),
    imageCopy: imageCopyZodModel.optional(),
    /** Seconds the Build took, when this Deployment ran one that has finished. */
    buildSeconds: z.number().optional(),
    /** A Git App's Deployment that runs an image an earlier build made, so it built nothing itself. */
    reusedImage: z.boolean().optional(),
    /** The Zeeli Vault version and environment this Deployment's Vault variables came from. */
    vault: z.object({ version: z.number(), projectName: z.string(), environmentName: z.string() }).optional(),
    trigger: deploymentTriggerZodModel.optional(),
    triggeredBy: z.string().optional(),
    cancelledBy: z.string().optional(),
});

export const deploymentDetailsResponseZodModel = deploymentInfoZodModel
    .omit({
        rolloutId: true,
        buildJobName: true,
        reusedImage: true,
    })
    .extend({
        appId: z.string(),
    });

export type DeploymentInfoModel = z.infer<typeof deploymentInfoZodModel>;
export type DeploymentStatus = z.infer<typeof deploymentStatusEnumZod>;

/** Statuses of a Deployment whose image ran: the one serving, and one another replaced. */
const RAN: ReadonlySet<DeploymentStatus> = new Set(["DEPLOYED", "SHUTDOWN"]);

/** Statuses of a Deployment still on its way: queued, building, or rolling out. */
const IN_PROGRESS: ReadonlySet<DeploymentStatus> = new Set(["PENDING", "BUILDING", "DEPLOYING"]);

export const isDeploymentInProgress = (status: DeploymentStatus) => IN_PROGRESS.has(status);

/** Whether a Deployment ran, so it left an image and a configuration a rollback can run again. */
export const leftImage = (status: DeploymentStatus) => RAN.has(status);

/** What the API answers for a rollback to a Deployment that never ran. */
export const NO_IMAGE_TO_ROLL_BACK_TO = "That Deployment never ran, so it has no image to go back to.";

/**
 * Why a Deployment of an App's history, newest first, can't be rolled back to: it is still on its way or it never
 * ran, so it has no image to run again, or it ran and is the App's latest. Undefined when it can. The dashboard,
 * `fastploy rollback` and the API share it.
 */
export function rollbackBlocker(
    item: Pick<DeploymentInfoModel, "deploymentId" | "status">,
    history: Pick<DeploymentInfoModel, "deploymentId">[],
): "current" | "in-progress" | "no-image" | undefined {
    if (!leftImage(item.status)) return IN_PROGRESS.has(item.status) ? "in-progress" : "no-image";
    return item.deploymentId === history[0]?.deploymentId ? "current" : undefined;
}

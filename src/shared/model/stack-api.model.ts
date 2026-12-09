import * as z from "zod";
import { deploymentStageZodModel } from "./deployment-info.model";
import { filePlanZodModel, servicePlanZodModel } from "./fastploy-plan.model";
import { repositoryPathZodModel } from "./stack.model";

/** Each address and whether it is live yet; `pending` while Fastploy still works on it. */
const addressesZodModel = z.array(
    z.object({ url: z.string(), status: z.string(), message: z.string().nullable(), pending: z.boolean() }),
);

const deployedServiceZodModel = z.object({
    name: z.string(),
    appId: z.string(),
    /** The App's Deployment; its log is at `/apps/:appId/deploy/:deploymentId/logs`. */
    deploymentId: z.string(),
    status: z.string(),
    errorMessage: z.string().nullable(),
    failedStage: deploymentStageZodModel.nullable(),
    image: z.string().nullable(),
    urls: z.array(z.string()),
    addresses: addressesZodModel,
});

export const stackDeploymentStatusZodModel = z.object({
    id: z.string(),
    stackId: z.string(),
    /** PENDING, DEPLOYING, DEPLOYED or ERROR. */
    status: z.string(),
    /** What started it: GITHUB (a push), CLI, MANUAL (the dashboard), RETRY, ROLLBACK or PROMOTE. */
    trigger: z.string(),
    commitSha: z.string().nullable(),
    errorMessage: z.string().nullable(),
    createdAt: z.date(),
    finishedAt: z.date().nullable(),
    services: z.array(deployedServiceZodModel),
    /**
     * The later deployment of another commit that finished after this one did, so this commit no longer
     * runs; null while it is the latest deployed commit.
     */
    replacedBy: z
        .object({ id: z.string(), commitSha: z.string().nullable(), finishedAt: z.date().nullable() })
        .nullable(),
});
export type StackDeploymentStatus = z.infer<typeof stackDeploymentStatusZodModel>;

export const fileStackSummaryZodModel = z.object({
    id: z.string(),
    projectId: z.string(),
    environmentId: z.string(),
    environment: z.object({ name: z.string(), slug: z.string(), type: z.string() }),
    repository: z.object({ owner: z.string(), name: z.string(), branch: z.string(), path: z.string() }),
    autoDeploy: z.boolean(),
    /** A push that arrived while a deployment ran; it deploys once that one ends. */
    queuedCommitSha: z.string().nullable(),
    /** Each pull request into the branch gets an Environment Preview, of type PREVIEW. */
    previews: z.boolean(),
    services: z.array(
        z.object({
            name: z.string(),
            appId: z.string(),
            appType: z.string(),
            urls: z.array(z.string()),
            addresses: addressesZodModel,
            /** The service's open Alerts, such as Replicas restarting or memory near its limit, oldest first. */
            alerts: z.array(z.object({ kind: z.string(), detail: z.string(), openedAt: z.date() })),
        }),
    ),
    latestDeployment: stackDeploymentStatusZodModel.nullable(),
});
export type FileStackSummary = z.infer<typeof fileStackSummaryZodModel>;

export const linkFileStackZodModel = z.object({
    environmentId: z.string().min(1),
    /** The repository as a git remote names it. */
    repository: z.object({ owner: z.string().min(1), name: z.string().min(1) }),
    /** Defaults to the repository's default branch. */
    branch: z.string().min(1).optional(),
    path: repositoryPathZodModel.optional(),
    autoDeploy: z.boolean().optional(),
});

export const stackPreviewsZodModel = z.object({ enabled: z.boolean() });

export const planRequestZodModel = z.object({
    /** A file to preview instead of the one on the linked branch; a preview cannot be applied. */
    file: z.string().max(262_144).optional(),
    /**
     * Images CI built, by service: a tag, a digest (`@sha256:…`) or a whole reference of the repository the
     * service's `image` names. The service runs it until the next one, or until the file's `image` changes.
     */
    images: z.record(z.string(), z.string().max(512)).optional(),
    /** One tag or digest for every service that runs an image, so a deploy never mixes versions; `images` wins. */
    imageTag: z.string().min(1).max(512).optional(),
    /**
     * Plan an earlier Stack Deployment again, of this Environment (a rollback) or of another one of the Project
     * that follows the same repository (a promotion): the file at its commit, and each image service at the
     * digest it ran then.
     */
    release: z.object({ stackDeploymentId: z.string().uuid() }).optional(),
});

export const planPreviewZodModel = filePlanZodModel
    .pick({ status: true, issues: true, missingSecrets: true, secretSource: true })
    .extend({ services: z.array(servicePlanZodModel) });

export const applyRequestZodModel = z.object({
    /** Orphaned services to delete with their data, by name. */
    deleteOrphans: z.array(z.string()).max(50).default([]),
    /** Applying again with the same key returns the deployment the first apply started instead of a new one. */
    idempotencyKey: z.string().trim().min(1).max(200).optional(),
    /** Why it deploys, for the deployment's trigger and its notifications. */
    reason: z.enum(["rollback", "promote"]).optional(),
});

/** A secret a Stack's latest plan waits for: the service that reads it, its name and its value. */
export const stackSecretZodModel = z.object({
    service: z.string().min(1).max(100),
    name: z.string().min(1).max(200),
    value: z.string().min(1).max(65_536),
});

export const stackSettingsZodModel = z.object({
    /** Apply safe plans on every push to the linked branch. */
    autoDeploy: z.boolean(),
});

export const applyResultZodModel = z.object({
    stackDeploymentId: z.string().optional(),
    waitingForSecrets: z.boolean(),
    changed: z.array(z.string()),
});

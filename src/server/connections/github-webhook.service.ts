import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import { Prisma } from "@prisma/client";
import * as z from "zod";
import type { DeploymentOrigin } from "@/shared/model/deployment-info.model";
import { mapConcurrent } from "@/shared/utils/concurrency.utils";
import dataAccess from "../adapters/db.client";
import githubAppAdapter from "../adapters/github-app.adapter";
import appService from "../apps/app.service";
import previewDeploymentService from "../deployments/preview-deployment.service";
import environmentPreviewService from "../stacks/file/environment-preview.service";
import fileStackService from "../stacks/file/file-stack.service";
import { liveChanges } from "../utils/live-changes.utils";
import githubAppService from "./github-app.service";
import githubInstallationService from "./github-installation.service";
import { matchesWatchPaths } from "./watch-paths.utils";

const pushSchema = z.object({
    ref: z.string(),
    after: z.string().regex(/^[a-f0-9]{40}$/i),
    repository: z.object({ name: z.string(), owner: z.object({ login: z.string() }) }),
    installation: z.object({ id: z.number().int().positive() }),
    commits: z
        .array(
            z.object({
                added: z.array(z.string()).default([]),
                modified: z.array(z.string()).default([]),
                removed: z.array(z.string()).default([]),
            }),
        )
        .default([]),
    head_commit: z.object({ id: z.string().regex(/^[a-f0-9]{40}$/i), message: z.string() }).nullish(),
    pusher: z.object({ name: z.string() }).nullish(),
});
type PushPayload = z.infer<typeof pushSchema>;

/** Its control plane stopped. Should it still run, its Apps deploy once all the same (see `deliveryDeploymentId`). */
const STALE_PROCESSING_MS = 15 * 60_000;
const DEPLOY_CONCURRENCY = 4;

type DeploymentIdFor = (appId: string) => string;

/**
 * An RFC 9562 version 8 UUID from a SHA-256 of both. Reserving an ID that exists returns that request, so an App
 * deploys once per GitHub event.
 */
function deliveryDeploymentId(deliveryId: string, appId: string) {
    const hex = createHash("sha256").update(`${deliveryId}\n${appId}`).digest("hex");
    const variant = ((Number.parseInt(hex[16], 16) & 0x3) | 0x8).toString(16);
    return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-8${hex.slice(13, 16)}-${variant}${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
}

/** One App's failure stops no other; the delivery then fails, so GitHub's redelivery deploys the ones that did not. */
async function deployApps(
    apps: { id: string }[],
    deploymentId: DeploymentIdFor,
    forceBuild: boolean,
    push: PushPayload,
    revision?: { gitCommitHash: string; gitCommitMessage: string },
) {
    const origin: DeploymentOrigin = { trigger: "push", triggeredBy: push.pusher?.name ?? null };
    const results = await mapConcurrent(apps, DEPLOY_CONCURRENCY, async ({ id }) => {
        try {
            await appService.buildAndDeploy(id, forceBuild, deploymentId(id), revision, origin);
            return [];
        } catch (error) {
            console.error(`[GitHubWebhook] App ${id} could not be deployed.`, error);
            return [error];
        }
    });
    const failures = results.flat();
    if (failures.length > 0)
        throw new AggregateError(failures, `${failures.length} of ${apps.length} Apps could not be deployed.`);
    return apps.length;
}

const pullRequestCheckSchema = z.object({
    action: z.string(),
    installation: z.object({ id: z.number().int().positive() }),
    pull_request: z.object({
        head: z.object({ sha: z.string().regex(/^[a-f0-9]{40}$/i) }),
        base: z.object({
            ref: z.string(),
            repo: z.object({ name: z.string(), owner: z.object({ login: z.string() }) }),
        }),
    }),
});

const installationSchema = z.object({
    action: z.enum(["suspend", "unsuspend", "deleted", "created", "new_permissions_accepted"]),
    installation: z.object({
        id: z.number().int().positive(),
        permissions: z.record(z.string(), z.string()).optional(),
    }),
});

class GitHubWebhookService {
    verifySignature(rawBody: Buffer, signature: string | null) {
        if (!signature?.startsWith("sha256=") || !githubAppAdapter.isConfigured()) return false;
        const expected = `sha256=${createHmac("sha256", githubAppAdapter.getWebhookSecret()).update(rawBody).digest("hex")}`;
        return (
            expected.length === signature.length &&
            timingSafeEqual(Buffer.from(expected, "utf8"), Buffer.from(signature, "utf8"))
        );
    }

    async handle(input: { deliveryId: string; event: string; payload: unknown }) {
        const installationId = z
            .object({ installation: z.object({ id: z.number() }).optional() })
            .safeParse(input.payload).data?.installation?.id;
        const installation = installationId
            ? await githubAppService.getByExternalInstallationId(String(installationId))
            : null;
        let delivery: { id: string } | undefined;
        try {
            delivery = await dataAccess.client.gitHubWebhookDelivery.create({
                data: {
                    organizationId: installation?.organizationId,
                    deliveryId: input.deliveryId,
                    event: input.event,
                    installationId: installationId ? String(installationId) : null,
                },
                select: { id: true },
            });
        } catch (error) {
            if (!(error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2002")) throw error;
            delivery = await this.reclaim(input.deliveryId);
            if (!delivery) return { duplicate: true, deployments: 0 };
        }

        try {
            const deploymentId = (appId: string) => deliveryDeploymentId(input.deliveryId, appId);
            const deployments =
                input.event === "push"
                    ? await this.handlePush(input.payload, deploymentId)
                    : input.event === "pull_request"
                      ? await this.handlePullRequest(input.payload, deploymentId)
                      : 0;
            if (input.event === "installation") await this.handleInstallation(input.payload);
            await dataAccess.client.gitHubWebhookDelivery.update({
                where: { id: delivery.id },
                data: { status: "PROCESSED", processedAt: new Date() },
            });
            return { duplicate: false, deployments };
        } catch (error) {
            await dataAccess.client.gitHubWebhookDelivery.update({
                where: { id: delivery.id },
                data: {
                    status: "FAILED",
                    errorMessage: error instanceof Error ? error.message : String(error),
                    processedAt: new Date(),
                },
            });
            throw error;
        }
    }

    /** Only one redelivery takes it. Undefined when it was processed or is still processing. */
    private async reclaim(deliveryId: string) {
        const [delivery] = await dataAccess.client.gitHubWebhookDelivery.updateManyAndReturn({
            where: {
                deliveryId,
                OR: [
                    { status: "FAILED" },
                    { status: "PROCESSING", updatedAt: { lt: new Date(Date.now() - STALE_PROCESSING_MS) } },
                ],
            },
            data: { status: "PROCESSING", errorMessage: null, processedAt: null },
            select: { id: true },
        });
        return delivery;
    }

    private async handlePullRequest(payload: unknown, deploymentId: DeploymentIdFor) {
        const deployments = await previewDeploymentService.handlePullRequest(payload, deploymentId);
        await this.postPlanChecks(payload);
        return deployments + (await environmentPreviewService.handlePullRequest(payload));
    }

    private async postPlanChecks(payload: unknown) {
        const parsed = pullRequestCheckSchema.safeParse(payload);
        if (!parsed.success || !["opened", "synchronize", "reopened"].includes(parsed.data.action)) return;
        const { installation, pull_request: pullRequest } = parsed.data;
        const stacks = await dataAccess.client.stack.findMany({
            where: {
                configurationMode: "FILE",
                // Environment Previews follow their pull request, not the branch they deploy.
                previewPullRequest: null,
                githubAppInstallation: { installationId: String(installation.id), suspendedAt: null, removedAt: null },
                githubRepositoryOwner: pullRequest.base.repo.owner.login,
                githubRepositoryName: pullRequest.base.repo.name,
                gitBranch: pullRequest.base.ref,
            },
            select: { id: true, organizationId: true },
        });
        await mapConcurrent(stacks, DEPLOY_CONCURRENCY, async (stack) => {
            try {
                await fileStackService.onPullRequest(stack.organizationId, stack.id, pullRequest.head.sha);
            } catch (error) {
                console.error(`[GitHubWebhook] The plan check of Stack ${stack.id} could not be posted.`, error);
            }
        });
    }

    private async handleInstallation(payload: unknown) {
        const parsed = installationSchema.safeParse(payload);
        if (!parsed.success) return;
        const installationId = String(parsed.data.installation.id);
        if (parsed.data.action === "deleted") {
            await githubInstallationService.markRemoved(installationId);
            return;
        }
        // The permissions come along, so a permission the owner accepts later, such as Deployments, takes effect.
        await githubAppService.updateInstallationStatus(
            installationId,
            parsed.data.action === "suspend" ? new Date() : null,
            parsed.data.installation.permissions,
        );
    }

    private async handlePush(payload: unknown, deploymentId: DeploymentIdFor) {
        const parsed = pushSchema.safeParse(payload);
        if (!parsed.success || /^0+$/.test(parsed.data.after)) return 0;
        const push = parsed.data;
        const activeInstallation = {
            installationId: String(push.installation.id),
            suspendedAt: null,
            removedAt: null,
        };
        const repository = {
            sourceType: "GITHUB",
            githubAppInstallation: activeInstallation,
            githubRepositoryOwner: push.repository.owner.login,
            githubRepositoryName: push.repository.name,
            autoDeploy: true,
            // Apps of a fastploy.yaml Stack deploy with their Stack.
            stackMemberships: { none: { stack: { configurationMode: "FILE" } } },
            // Previews follow their pull request, not pushes to its branch.
            previewSourceAppId: null,
            deletionStatus: null,
        } satisfies Prisma.AppWhereInput;

        const deployed = push.ref.startsWith("refs/tags/")
            ? await this.deployTaggedCommit(push, repository, deploymentId)
            : await this.deployBranch(push, repository, activeInstallation, deploymentId);
        // The deploy buttons of Apps on this repository compare their running commit with its branch heads.
        await publishRepositoryApps(push);
        return deployed;
    }

    private async deployBranch(
        push: PushPayload,
        repository: Prisma.AppWhereInput,
        activeInstallation: Prisma.GitHubAppInstallationWhereInput,
        deploymentId: DeploymentIdFor,
    ) {
        const branch = push.ref.replace(/^refs\/heads\//, "");
        const changedPaths = new Set(
            push.commits.flatMap((commit) => [...commit.added, ...commit.modified, ...commit.removed]),
        );
        const apps = await dataAccess.client.app.findMany({
            where: { ...repository, deployTrigger: "PUSH", gitBranch: branch },
            select: { id: true, watchPaths: true },
        });
        const watchedApps = apps.filter((app) => matchesWatchPaths(app.watchPaths, changedPaths));
        const planned = await this.planFileStacks(push, branch, activeInstallation);
        // A push names a new commit, so only another Environment's build of it with the same inputs is reused.
        return planned + (await deployApps(watchedApps, deploymentId, false, push));
    }

    /** Whatever branch the App otherwise follows. */
    private async deployTaggedCommit(
        push: PushPayload,
        repository: Prisma.AppWhereInput,
        deploymentId: DeploymentIdFor,
    ) {
        if (!push.head_commit) return 0;
        const apps = await dataAccess.client.app.findMany({
            where: { ...repository, deployTrigger: "TAG" },
            select: { id: true },
        });
        const revision = { gitCommitHash: push.head_commit.id, gitCommitMessage: push.head_commit.message };
        return deployApps(apps, deploymentId, false, push, revision);
    }

    /** Automatic Stacks apply a safe plan. One Stack's failure is logged and does not stop the others. */
    private async planFileStacks(
        push: PushPayload,
        branch: string,
        githubAppInstallation: Prisma.GitHubAppInstallationWhereInput,
    ) {
        const stacks = await dataAccess.client.stack.findMany({
            where: {
                configurationMode: "FILE",
                // Environment Previews follow their pull request, not the branch they deploy.
                previewPullRequest: null,
                githubAppInstallation,
                githubRepositoryOwner: push.repository.owner.login,
                githubRepositoryName: push.repository.name,
                gitBranch: branch,
            },
            select: { id: true, organizationId: true },
        });
        const plans = await mapConcurrent(stacks, DEPLOY_CONCURRENCY, async (stack) => {
            try {
                return await fileStackService.onPush(stack.organizationId, stack.id, push.after);
            } catch (error) {
                console.error(`[GitHubWebhook] fastploy.yaml of Stack ${stack.id} could not be planned.`, error);
                return undefined;
            }
        });
        return plans.filter(Boolean).length;
    }
}

const githubWebhookService = new GitHubWebhookService();
export default githubWebhookService;

async function publishRepositoryApps(push: PushPayload) {
    const apps = await dataAccess.client.app.findMany({
        where: {
            sourceType: "GITHUB",
            githubRepositoryOwner: push.repository.owner.login,
            githubRepositoryName: push.repository.name,
            deletionStatus: null,
        },
        select: { id: true, projectId: true },
    });
    for (const app of apps) liveChanges.publish({ topic: "app", id: app.id, projectId: app.projectId });
}

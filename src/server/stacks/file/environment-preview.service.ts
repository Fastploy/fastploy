import type { Prisma, Stack } from "@prisma/client";
import { MAX_PREVIEWS } from "@/shared/model/app-git-automation.model";
import { planIsSafe } from "@/shared/model/fastploy-plan.model";
import { ServiceException } from "@/shared/model/service.exception.model";
import { mapConcurrent } from "@/shared/utils/concurrency.utils";
import dataAccess from "../../adapters/db.client";
import githubAppService from "../../connections/github-app.service";
import { pullRequestEventSchema } from "../../deployments/preview-deployment.service";
import environmentService from "../../projects/environment.service";
import { liveChanges } from "../../utils/live-changes.utils";
import { eachApart } from "../../utils/pass.utils";
import environmentPreviewCommentService from "./environment-preview-comment.service";
import fileApplyService from "./file-apply.service";
import fileStackService from "./file-stack.service";

/** The rest change nothing a preview runs. */
const FOLLOWED_ACTIONS = ["opened", "reopened", "synchronize", "closed"];

const previewInclude = { environment: { select: { deletionRequestedAt: true } } } as const;
type PreviewStack = Prisma.StackGetPayload<{ include: typeof previewInclude }>;
type SourceStack = Stack & { environment: { computeId: string } };

/**
 * Each event reads the pull request from GitHub and follows it as it is now, so a repeated or late delivery changes
 * nothing.
 */
class EnvironmentPreviewService {
    async handlePullRequest(payload: unknown): Promise<number> {
        const parsed = pullRequestEventSchema.safeParse(payload);
        if (!parsed.success || !FOLLOWED_ACTIONS.includes(parsed.data.action)) return 0;
        const { number, installation, pull_request: pullRequest } = parsed.data;
        // A fork's code would run with Preview variables.
        if (pullRequest.head.repo?.full_name !== pullRequest.base.repo.full_name) return 0;
        const stacks = await dataAccess.client.stack.findMany({
            where: {
                configurationMode: "FILE",
                previewsEnabled: true,
                previewPullRequest: null,
                githubAppInstallation: { installationId: String(installation.id), suspendedAt: null, removedAt: null },
                githubRepositoryOwner: pullRequest.base.repo.owner.login,
                githubRepositoryName: pullRequest.base.repo.name,
                gitBranch: pullRequest.base.ref,
            },
            include: { environment: { select: { computeId: true } } },
        });
        const followed = await mapConcurrent(stacks, 4, (stack) =>
            this.follow(stack, number).catch((error: unknown) => {
                console.error(`[EnvironmentPreviews] Pull request #${number} of Stack ${stack.id} failed.`, error);
                return false;
            }),
        );
        return followed.filter(Boolean).length;
    }

    /** Off deletes the open ones. */
    async setEnabled(organizationId: string, stackId: string, enabled: boolean) {
        const stack = await fileStackService.getStack(organizationId, stackId);
        if (stack.previewPullRequest !== null)
            throw new ServiceException("An Environment Preview follows its pull request and has no previews.");
        try {
            await dataAccess.client.stack.update({ where: { id: stack.id }, data: { previewsEnabled: enabled } });
        } finally {
            liveChanges.publish({ topic: "stack", id: stack.id, projectId: stack.projectId });
        }
        if (enabled) return;
        const previews = await dataAccess.client.stack.findMany({
            where: { previewSourceStackId: stack.id, environment: { deletionRequestedAt: null } },
            select: { environmentId: true },
        });
        await mapConcurrent(previews, 4, ({ environmentId }) => environmentService.deleteWithApps(environmentId));
    }

    /** For webhooks that never arrived. One failure does not stop the others. */
    async reconcile() {
        try {
            const [previews, unlinked] = await Promise.all([
                dataAccess.client.stack.findMany({
                    where: { previewPullRequest: { not: null }, environment: { deletionRequestedAt: null } },
                    include: { previewSourceStack: { select: { previewsEnabled: true } } },
                }),
                dataAccess.client.environment.findMany({
                    where: { type: "PREVIEW", deletionRequestedAt: null, stacks: { none: {} } },
                    select: { id: true },
                }),
            ]);
            await Promise.all([
                eachApart(
                    unlinked,
                    4,
                    ({ id }) => `[EnvironmentPreviews] Preview ${id} was not removed.`,
                    ({ id }) => environmentService.deleteWithApps(id),
                ),
                mapConcurrent(previews, 4, async (preview) => {
                    try {
                        if (await this.isDone(preview)) await environmentService.deleteWithApps(preview.environmentId);
                    } catch (error) {
                        console.warn(
                            `[EnvironmentPreviews] Could not check the pull request of Stack ${preview.id}.`,
                            error,
                        );
                    }
                }),
            ]);
        } catch (error) {
            console.error("[EnvironmentPreviews] Reconciliation failed.", error);
        }
    }

    /** So they need no new push. Never rejects. */
    async retryWaiting(appId: string): Promise<number> {
        try {
            const member = await dataAccess.client.stackMember.findFirst({
                where: { appId, stack: { configurationMode: "FILE", previewsEnabled: true, previewPullRequest: null } },
                select: { serviceName: true, stack: { include: { environment: { select: { computeId: true } } } } },
            });
            if (!member) return 0;
            const { serviceName, stack: source } = member;
            const previews = await dataAccess.client.stack.findMany({
                where: { previewSourceStackId: source.id, environment: { deletionRequestedAt: null } },
                select: { id: true, previewPullRequest: true },
            });
            const waiting = await mapConcurrent(previews, 4, async (preview) => {
                const plan = await fileStackService.latestPlan(source.organizationId, preview.id);
                const waits = plan?.missingSecrets.some(({ service }) => service === serviceName);
                return waits && preview.previewPullRequest !== null ? [preview.previewPullRequest] : [];
            });
            const started = await mapConcurrent(waiting.flat(), 4, (number) => this.follow(source, number));
            return started.filter(Boolean).length;
        } catch (error) {
            console.error(
                `[EnvironmentPreviews] Previews waiting for the Preview variables of App ${appId} failed.`,
                error,
            );
            return 0;
        }
    }

    private async isDone(preview: Stack & { previewSourceStack: { previewsEnabled: boolean } | null }) {
        if (!preview.previewSourceStack?.previewsEnabled) return true;
        const pullRequest = await githubAppService.getPullRequest(
            preview.organizationId,
            fileStackService.selection(preview),
            preview.previewPullRequest as number,
        );
        return pullRequest.state !== "open";
    }

    private async follow(source: SourceStack, number: number) {
        const [pullRequest, existing] = await Promise.all([
            githubAppService.getPullRequest(source.organizationId, fileStackService.selection(source), number),
            dataAccess.client.stack.findUnique({
                where: {
                    previewSourceStackId_previewPullRequest: {
                        previewSourceStackId: source.id,
                        previewPullRequest: number,
                    },
                },
                include: previewInclude,
            }),
        ]);
        if (pullRequest.state !== "open") {
            if (existing && !existing.environment.deletionRequestedAt)
                await environmentService.deleteWithApps(existing.environmentId);
            return false;
        }
        const preview = existing ?? (await this.create(source, number, pullRequest.head.ref));
        // One still being deleted, after a quick close and reopen, is replaced by a push once it is gone.
        if (!preview || preview.environment.deletionRequestedAt) return false;
        const started = await this.deploy(source.id, preview, pullRequest.head.sha);
        // Above all when it waits for Preview variables and nothing else would say so.
        await environmentPreviewCommentService.update(preview.id);
        return started;
    }

    private async create(source: SourceStack, pullRequest: number, branch: string): Promise<PreviewStack | null> {
        const open = await dataAccess.client.stack.count({
            where: { previewSourceStackId: source.id, environment: { deletionRequestedAt: null } },
        });
        if (open >= MAX_PREVIEWS) {
            console.log(
                `[EnvironmentPreviews] ${source.name} has ${open} previews. Skipping pull request #${pullRequest}.`,
            );
            return null;
        }
        try {
            return await dataAccess.client.$transaction(async (tx) => {
                const environment = await environmentService.create(
                    source.organizationId,
                    source.projectId,
                    { name: `PR #${pullRequest}`, type: "PREVIEW", computeId: source.environment.computeId },
                    tx,
                );
                return tx.stack.create({
                    data: {
                        organizationId: source.organizationId,
                        projectId: source.projectId,
                        environmentId: environment.id,
                        name: source.name,
                        configurationMode: "FILE",
                        sourceType: "GITHUB",
                        githubAppInstallationId: source.githubAppInstallationId,
                        githubRepositoryId: source.githubRepositoryId,
                        githubRepositoryOwner: source.githubRepositoryOwner,
                        githubRepositoryName: source.githubRepositoryName,
                        gitBranch: branch,
                        sourcePath: source.sourcePath,
                        previewSourceStackId: source.id,
                        previewPullRequest: pullRequest,
                    },
                    include: previewInclude,
                });
            });
        } catch (error) {
            // Another delivery created it first, or the Project has an Environment of that name.
            if (!(error instanceof ServiceException)) throw error;
            console.warn(`[EnvironmentPreviews] No preview for pull request #${pullRequest}: ${error.message}`);
            return null;
        } finally {
            liveChanges.publish({ topic: "organization", id: source.organizationId, kind: "projects" });
        }
    }

    /**
     * The plan counted the secrets new services lacked before applying gave them theirs, so when it waits for secrets
     * it applies once more.
     */
    private async deploy(sourceStackId: string, preview: PreviewStack, headSha: string) {
        await fileApplyService.copyPreviewVariables(sourceStackId, preview.id);
        const applied = await this.apply(preview, headSha);
        if (applied?.waitingForSecrets) return !!(await this.apply(preview, headSha))?.stackDeploymentId;
        return !!applied?.stackDeploymentId;
    }

    private async apply(preview: PreviewStack, headSha: string) {
        const plan = await fileStackService.planFromGitHub(preview.organizationId, preview.id, headSha);
        if (!planIsSafe({ ...plan, missingSecrets: [] })) return undefined;
        return fileStackService.applyOrQueue(preview.organizationId, plan.id, preview, headSha);
    }
}

const environmentPreviewService = new EnvironmentPreviewService();
export default environmentPreviewService;

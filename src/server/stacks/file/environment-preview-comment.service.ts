import { stackPath } from "@/shared/utils/dashboard-paths.utils";
import dataAccess from "../../adapters/db.client";
import githubAppAdapter from "../../adapters/github-app.adapter";
import { configuredPublicOrigin } from "../../utils/public-origin.utils";
import { type PreviewCommentState, previewCommentBody } from "./environment-preview-comment.utils";

type Installation = { permissions: unknown; suspendedAt: Date | null; removedAt: Date | null };

/**
 * The API and the worker both comment, often at once: the first to store this claim posts, the other waits for its ID
 * and edits. A claim older than a minute was lost with its process, so it is taken over.
 */
const CLAIM = "pending:";
const CLAIM_TTL_MS = 60_000;
const CLAIM_WAIT_MS = 1000;
const CLAIM_WAITS = 10;
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** An installation whose permissions were never stored is tried; GitHub's refusal is only logged. */
function mayComment(installation: Installation | null): installation is Installation {
    if (!installation || installation.suspendedAt || installation.removedAt) return false;
    const permissions = installation.permissions as Record<string, string> | null;
    return !permissions || permissions.pull_requests === "write";
}

/**
 * It reaches people even where the plan check cannot, since it needs only the permission previews already need. Writes
 * run one after another per preview and only log what fails.
 */
class EnvironmentPreviewCommentService {
    private queues = new Map<string, Promise<void>>();

    async updateForStackDeployment(stackDeploymentId: string) {
        const deployment = await dataAccess.client.stackDeployment.findUnique({
            where: { id: stackDeploymentId },
            select: { stack: { select: { id: true, previewPullRequest: true } } },
        });
        if (deployment?.stack.previewPullRequest) await this.update(deployment.stack.id);
    }

    /** Never rejects. */
    update(stackId: string) {
        const next = (this.queues.get(stackId) ?? Promise.resolve())
            .then(() => this.write(stackId))
            .catch((error: unknown) =>
                console.warn(`[EnvironmentPreviews] Could not comment on the pull request of Stack ${stackId}.`, error),
            );
        this.queues.set(stackId, next);
        return next.finally(() => {
            if (this.queues.get(stackId) === next) this.queues.delete(stackId);
        });
    }

    private async write(stackId: string) {
        const preview = await dataAccess.client.stack.findUnique({
            where: { id: stackId },
            select: {
                projectId: true,
                environmentId: true,
                previewPullRequest: true,
                previewCommentId: true,
                githubRepositoryId: true,
                githubRepositoryOwner: true,
                githubRepositoryName: true,
                githubAppInstallation: {
                    select: { installationId: true, permissions: true, suspendedAt: true, removedAt: true },
                },
                previewSourceStack: { select: { environment: { select: { name: true, slug: true } } } },
                drafts: { orderBy: { createdAt: "desc" }, take: 1, select: { planJson: true } },
                deployments: {
                    orderBy: { createdAt: "desc" },
                    take: 1,
                    select: { status: true, errorMessage: true, release: { select: { sourceCommitSha: true } } },
                },
            },
        });
        const installation = preview?.githubAppInstallation ?? null;
        if (!preview?.previewPullRequest || !preview.previewSourceStack || !mayComment(installation)) return;
        const { githubRepositoryId, githubRepositoryOwner, githubRepositoryName } = preview;
        if (!githubRepositoryId || !githubRepositoryOwner || !githubRepositoryName) return;
        const body = previewCommentBody(await this.state(stackId, preview));
        if (!body) return;
        const existing = await this.commentToEdit(stackId, preview.previewCommentId);
        // Still posting elsewhere: that writer's next update says the latest.
        if (existing === undefined) return;
        const commentId = await githubAppAdapter.writePullRequestComment(
            installation.installationId,
            githubRepositoryId,
            githubRepositoryOwner,
            githubRepositoryName,
            {
                pullRequest: preview.previewPullRequest,
                commentId: existing,
                body,
                marker: `fastploy-environment-preview ${stackId}`,
            },
        );
        if (commentId !== existing)
            await dataAccess.client.stack.update({ where: { id: stackId }, data: { previewCommentId: commentId } });
    }

    /** Undefined when another writer holds the claim and has not stored the comment's ID yet. */
    private async commentToEdit(stackId: string, stored: string | null): Promise<string | null | undefined> {
        if (stored && !stored.startsWith(CLAIM)) return stored;
        if (stored && Date.now() - Number(stored.slice(CLAIM.length)) < CLAIM_TTL_MS)
            return this.storedComment(stackId);
        const claimed = await dataAccess.client.stack.updateMany({
            where: { id: stackId, previewCommentId: stored },
            data: { previewCommentId: `${CLAIM}${Date.now()}` },
        });
        return claimed.count === 1 ? null : this.storedComment(stackId);
    }

    private async storedComment(stackId: string, waits = CLAIM_WAITS): Promise<string | undefined> {
        if (waits === 0) return undefined;
        await sleep(CLAIM_WAIT_MS);
        const stack = await dataAccess.client.stack.findUnique({
            where: { id: stackId },
            select: { previewCommentId: true },
        });
        const id = stack?.previewCommentId;
        if (id && !id.startsWith(CLAIM)) return id;
        return this.storedComment(stackId, waits - 1);
    }

    private async state(
        stackId: string,
        preview: {
            projectId: string;
            environmentId: string;
            previewSourceStack: { environment: { name: string; slug: string } } | null;
            drafts: { planJson: unknown }[];
            deployments: { status: string; errorMessage: string | null; release: { sourceCommitSha: string | null } }[];
        },
    ): Promise<PreviewCommentState> {
        const appDomain = await dataAccess.client.appDomain.findFirst({
            where: { status: "ACTIVE", app: { stackMemberships: { some: { stackId } } } },
            orderBy: { createdAt: "asc" },
            select: { hostname: true, pathPrefix: true },
        });
        const origin = configuredPublicOrigin();
        const plan = preview.drafts[0]?.planJson as { missingSecrets?: PreviewCommentState["missingSecrets"] } | null;
        const deployment = preview.deployments[0];
        return {
            sourceEnvironment: preview.previewSourceStack?.environment ?? { name: "", slug: "" },
            missingSecrets: plan?.missingSecrets ?? [],
            deployment: deployment
                ? {
                      status: deployment.status,
                      commitSha: deployment.release.sourceCommitSha,
                      errorMessage: deployment.errorMessage,
                  }
                : null,
            url: appDomain
                ? `https://${appDomain.hostname}${appDomain.pathPrefix === "/" ? "" : appDomain.pathPrefix}`
                : origin && `${origin}${stackPath({ ...preview, stackId })}`,
        };
    }
}

const environmentPreviewCommentService = new EnvironmentPreviewCommentService();
export default environmentPreviewCommentService;

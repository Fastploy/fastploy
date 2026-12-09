import type { GitHubAppInstallation } from "@prisma/client";
import { appPath, stackPath } from "@/shared/utils/dashboard-paths.utils";
import dataAccess from "../adapters/db.client";
import githubAppAdapter from "../adapters/github-app.adapter";
import environmentPreviewCommentService from "../stacks/file/environment-preview-comment.service";
import { configuredPublicOrigin } from "../utils/public-origin.utils";

type GitHubStatus = Parameters<typeof githubAppAdapter.createDeploymentStatus>[5];

/** Queued and replaced Deployments are not reported. */
const statuses: Record<string, Pick<GitHubStatus, "state" | "description">> = {
    BUILDING: { state: "in_progress", description: "Building" },
    DEPLOYING: { state: "in_progress", description: "Deploying" },
    APPLIED: { state: "success", description: "Deployed" },
    DEPLOYED: { state: "success", description: "Deployed" },
    ERROR: { state: "failure", description: "The deployment failed." },
    CANCELLED: { state: "failure", description: "Cancelled" },
};

type Installation = Pick<
    GitHubAppInstallation,
    "installationId" | "accountLogin" | "permissions" | "suspendedAt" | "removedAt"
>;
const installationSelect = {
    installationId: true,
    accountLogin: true,
    permissions: true,
    suspendedAt: true,
    removedAt: true,
} as const;
const repositorySelect = {
    githubAppInstallation: { select: installationSelect },
    githubRepositoryId: true,
    githubRepositoryOwner: true,
    githubRepositoryName: true,
} as const;
const liveAppDomain = {
    where: { status: "ACTIVE" },
    orderBy: { createdAt: "asc" },
    select: { hostname: true, pathPrefix: true },
} as const;

type Source = {
    githubAppInstallation: Installation | null;
    githubRepositoryId: string | null;
    githubRepositoryOwner: string | null;
    githubRepositoryName: string | null;
};

type Report = {
    source: Source;
    commit: string;
    environment: string;
    transient: boolean;
    production: boolean;
    status: string;
    errorMessage: string | null;
    githubDeploymentId: string | null;
    saveGitHubDeploymentId: (id: string) => Promise<unknown>;
    environmentUrl?: string;
    logUrl?: string;
};

function dashboardUrl(path: string) {
    const origin = configuredPublicOrigin();
    return origin && `${origin}${path}`;
}

function appDomainUrl(appDomain: { hostname: string; pathPrefix: string } | null | undefined) {
    return appDomain && `https://${appDomain.hostname}${appDomain.pathPrefix === "/" ? "" : appDomain.pathPrefix}`;
}

function repositoryOf(source: Source) {
    const {
        githubAppInstallation: installation,
        githubRepositoryId,
        githubRepositoryOwner,
        githubRepositoryName,
    } = source;
    if (!installation || !githubRepositoryId || !githubRepositoryOwner || !githubRepositoryName) return undefined;
    return {
        installation,
        args: [installation.installationId, githubRepositoryId, githubRepositoryOwner, githubRepositoryName] as const,
    };
}

/**
 * A fastploy.yaml Stack Deployment is one GitHub deployment in its Environment; an App deployed on its own is one in
 * "<Environment> / <App>", and a Preview's is transient. Runs in the background and only logs failures: GitHub never
 * holds up or fails a Deployment.
 */
class GitHubDeploymentService {
    private queues = new Map<string, Promise<void>>();
    private warned = new Set<string>();

    /** A Stack's Apps are reported with their Stack Deployment. */
    reportAppDeployment(deploymentId: string) {
        return this.enqueue(`App Deployment ${deploymentId}`, () => this.appReport(deploymentId));
    }

    /**
     * An Environment Preview's pull request comment says so too, since GitHub shows a deployment only to an
     * installation with the Deployments permission.
     */
    reportStackDeployment(stackDeploymentId: string) {
        void environmentPreviewCommentService
            .updateForStackDeployment(stackDeploymentId)
            .catch((error: unknown) =>
                console.warn(
                    `[GitHub] Could not comment on the preview of Stack Deployment ${stackDeploymentId}.`,
                    error,
                ),
            );
        return this.enqueue(`Stack Deployment ${stackDeploymentId}`, () => this.stackReport(stackDeploymentId));
    }

    private enqueue(key: string, load: () => Promise<Report | undefined>) {
        const next = (this.queues.get(key) ?? Promise.resolve())
            .then(async () => {
                const report = await load();
                if (report) await this.send(report);
            })
            .catch((error: unknown) => console.warn(`[GitHub] Could not report ${key} to GitHub.`, error));
        this.queues.set(key, next);
        return next.finally(() => {
            if (this.queues.get(key) === next) this.queues.delete(key);
        });
    }

    private async send(report: Report) {
        const status = statuses[report.status];
        const repository = repositoryOf(report.source);
        if (!status || !repository || !this.mayDeploy(repository.installation)) return;
        let id = report.githubDeploymentId;
        if (!id) {
            id = await githubAppAdapter.createDeployment(...repository.args, {
                ref: report.commit,
                environment: report.environment,
                transient: report.transient,
                production: report.production,
            });
            await report.saveGitHubDeploymentId(id);
        }
        await githubAppAdapter.createDeploymentStatus(...repository.args, id, {
            ...status,
            // An error's first line; the rest is what the Compute said, for the dashboard's "Technical details".
            description: (status.state === "failure" && report.errorMessage?.split("\n")[0]) || status.description,
            environmentUrl: report.environmentUrl,
            logUrl: report.logUrl,
        });
    }

    /** An installation without the Deployments permission is skipped, and said so once per process. */
    private mayDeploy(installation: Installation) {
        if (installation.suspendedAt || installation.removedAt) return false;
        const permissions = installation.permissions as Record<string, string> | null;
        if (permissions?.deployments === "write") return true;
        if (!this.warned.has(installation.installationId)) {
            this.warned.add(installation.installationId);
            console.warn(
                `[GitHub] The Fastploy GitHub App on ${installation.accountLogin} lacks the Deployments permission, so Deployments are not reported to GitHub there.`,
            );
        }
        return false;
    }

    private async appReport(deploymentId: string): Promise<Report | undefined> {
        const [deployment, stackChild] = await Promise.all([
            dataAccess.client.appDeployment.findUnique({
                where: { id: deploymentId },
                select: {
                    status: true,
                    errorMessage: true,
                    gitCommitHash: true,
                    githubDeploymentId: true,
                    app: {
                        select: {
                            ...repositorySelect,
                            id: true,
                            name: true,
                            projectId: true,
                            environmentId: true,
                            sourceType: true,
                            previewSourceAppId: true,
                            environment: { select: { name: true, type: true } },
                            domains: { ...liveAppDomain, take: 1 },
                        },
                    },
                },
            }),
            dataAccess.client.stackDeploymentApp.findUnique({ where: { deploymentId }, select: { id: true } }),
        ]);
        if (!deployment?.gitCommitHash || deployment.app.sourceType !== "GITHUB" || stackChild) return undefined;
        const { app } = deployment;
        return {
            ...deployment,
            source: app,
            commit: deployment.gitCommitHash,
            environment: `${app.environment.name} / ${app.name}`,
            transient: app.previewSourceAppId !== null,
            production: app.environment.type === "PRODUCTION",
            saveGitHubDeploymentId: (githubDeploymentId) =>
                dataAccess.client.appDeployment.update({ where: { id: deploymentId }, data: { githubDeploymentId } }),
            environmentUrl: appDomainUrl(app.domains[0]) ?? dashboardUrl(appPath({ ...app, appId: app.id })),
            logUrl: dashboardUrl(appPath({ ...app, appId: app.id, tab: "deployments", logs: deploymentId })),
        };
    }

    private async stackReport(stackDeploymentId: string): Promise<Report | undefined> {
        const deployment = await dataAccess.client.stackDeployment.findUnique({
            where: { id: stackDeploymentId },
            select: {
                status: true,
                errorMessage: true,
                githubDeploymentId: true,
                release: { select: { sourceCommitSha: true } },
                stack: {
                    select: {
                        ...repositorySelect,
                        id: true,
                        projectId: true,
                        environmentId: true,
                        configurationMode: true,
                        environment: { select: { name: true, type: true } },
                    },
                },
            },
        });
        const commit = deployment?.release.sourceCommitSha;
        if (!commit || deployment.stack.configurationMode !== "FILE") return undefined;
        const { stack } = deployment;
        const appDomain = await dataAccess.client.appDomain.findFirst({
            ...liveAppDomain,
            where: { ...liveAppDomain.where, app: { stackMemberships: { some: { stackId: stack.id } } } },
        });
        return {
            ...deployment,
            source: stack,
            commit,
            environment: stack.environment.name,
            // An Environment Preview goes away with its pull request.
            transient: stack.environment.type === "PREVIEW",
            production: stack.environment.type === "PRODUCTION",
            saveGitHubDeploymentId: (githubDeploymentId) =>
                dataAccess.client.stackDeployment.update({
                    where: { id: stackDeploymentId },
                    data: { githubDeploymentId },
                }),
            environmentUrl: appDomainUrl(appDomain) ?? dashboardUrl(stackPath({ ...stack, stackId: stack.id })),
            logUrl: dashboardUrl(stackPath({ ...stack, stackId: stack.id, tab: "deployments" })),
        };
    }
}

const githubDeploymentService = new GitHubDeploymentService();
export default githubDeploymentService;

import type { App, Prisma } from "@prisma/client";
import * as z from "zod";
import { MAX_PREVIEWS } from "@/shared/model/app-git-automation.model";
import { ServiceException } from "@/shared/model/service.exception.model";
import { mapConcurrent } from "@/shared/utils/concurrency.utils";
import dataAccess from "../adapters/db.client";
import appService from "../apps/app.service";
import appDeletionService from "../apps/app-deletion.service";
import appDomainService from "../domains/app-domain.service";
import generatedDomainService from "../domains/generated-domain.service";
import { liveChanges } from "../utils/live-changes.utils";

export const pullRequestEventSchema = z.object({
    action: z.string(),
    number: z.number().int().positive(),
    installation: z.object({ id: z.number().int().positive() }),
    pull_request: z.object({
        title: z.string(),
        head: z.object({
            ref: z.string(),
            sha: z.string().regex(/^[a-f0-9]{40}$/i),
            repo: z.object({ full_name: z.string() }).nullish(),
        }),
        base: z.object({
            ref: z.string(),
            repo: z.object({ full_name: z.string(), name: z.string(), owner: z.object({ login: z.string() }) }),
        }),
    }),
});

/**
 * The only settings a preview copies from its App: how it builds, starts, sizes and checks itself. Everything
 * else starts at its default, so a column added later is never copied by accident. Left out on purpose: the
 * App's variables and Preview variables (a preview reads the Preview variables when it deploys), its
 * Environment and network peers (App IDs of that Environment), webhook, automation, scaling, Volumes and file
 * mounts, Git and registry credentials (GitHub previews clone with the installation), build arguments (they
 * can hold secrets; a preview build reads its Preview variables), privileged mode (a preview runs unreviewed
 * code), its protection (a preview always starts with Team protection) and its Zeeli Vault hash. It does copy
 * traffic protection and the traffic rules.
 */
const COPIED = [
    "appType",
    "iconSource",
    "projectId",
    "sourceType",
    "buildMethod",
    "containerCommand",
    "containerEntrypointJson",
    "containerArgs",
    "preDeployCommand",
    "preDeployBackup",
    "securityContextRunAsUser",
    "securityContextRunAsGroup",
    "securityContextFsGroup",
    "gitUrl",
    "githubAppInstallationId",
    "githubRepositoryId",
    "githubRepositoryOwner",
    "githubRepositoryName",
    "dockerfilePath",
    "dockerBuildContext",
    "dockerBuildTarget",
    "rootDirectory",
    "buildVariableNames",
    "vaultSelection",
    "vaultKeys",
    "availabilityMode",
    "memoryReservation",
    "memoryLimit",
    "cpuReservation",
    "cpuLimit",
    "inboundTraffic",
    "outboundTraffic",
    // Traffic protection, so a preview answers like its App; allowed addresses keep it as closed as the App.
    "rateLimit",
    "rateLimitAverage",
    "rateLimitPeriod",
    "rateLimitBurst",
    "rateLimitConcurrent",
    "allowedAddresses",
    "securityHeaders",
    "healthChechHttpGetPath",
    "healthCheckHttpScheme",
    "healthCheckHttpHeadersJson",
    "healthCheckHttpPort",
    "healthCheckPeriodSeconds",
    "healthCheckTimeoutSeconds",
    "healthCheckFailureThreshold",
    "healthCheckTcpPort",
    "healthCheckCommand",
    "healthCheckStartPeriodSeconds",
    "healthCheckStartIntervalSeconds",
    "stopSignal",
    "stopGracePeriodSeconds",
] as const satisfies (keyof App)[];

type PreviewSource = Prisma.AppGetPayload<{ include: { appPorts: true; appBasicAuths: true; domains: true } }>;

const PREVIEW_CONCURRENCY = 4;

function deletePreviews(previews: { id: string }[]) {
    return mapConcurrent(previews, PREVIEW_CONCURRENCY, (preview) => appDeletionService.deleteById(preview.id));
}

/**
 * Its Preview Environment is another Environment of the Project, whose Compute, shared variables and Zeeli Vault link
 * the preview uses. Only branches of the same repository get previews, and none receives the App's own variables.
 */
class PreviewDeploymentService {
    /** `deploymentId` names each preview's Deployment, so a redelivered event deploys it once. */
    async handlePullRequest(payload: unknown, deploymentId: (appId: string) => string): Promise<number> {
        const parsed = pullRequestEventSchema.safeParse(payload);
        if (!parsed.success) return 0;
        const { action, number, installation, pull_request: pullRequest } = parsed.data;
        if (pullRequest.head.repo?.full_name !== pullRequest.base.repo.full_name) return 0;

        const sources = await dataAccess.client.app.findMany({
            where: {
                sourceType: "GITHUB",
                previewEnvironmentId: { not: null },
                previewSourceAppId: null,
                deletionStatus: null,
                githubAppInstallation: { installationId: String(installation.id), suspendedAt: null, removedAt: null },
                githubRepositoryOwner: pullRequest.base.repo.owner.login,
                githubRepositoryName: pullRequest.base.repo.name,
                gitBranch: pullRequest.base.ref,
            },
            include: {
                appPorts: true,
                appBasicAuths: true,
                domains: true,
                stackMemberships: { where: { stack: { previewsEnabled: true } }, select: { id: true } },
            },
        });

        if (action === "closed") {
            const previews = await dataAccess.client.app.findMany({
                where: { previewSourceAppId: { in: sources.map(({ id }) => id) }, previewPullRequest: number },
                select: { id: true },
            });
            await deletePreviews(previews);
            return previews.length;
        }
        if (!["opened", "reopened", "synchronize"].includes(action)) return 0;

        // A source in a fastploy.yaml Stack is previewed with the rest of the file in an Environment Preview.
        const deployed = await mapConcurrent(
            sources.filter((source) => source.stackMemberships.length === 0),
            PREVIEW_CONCURRENCY,
            async (source) => {
                const preview = await this.findOrCreatePreview(source, number, pullRequest.head.ref);
                if (!preview) return false;
                await appService.buildAndDeploy(
                    preview.id,
                    false,
                    deploymentId(preview.id),
                    { gitCommitHash: pullRequest.head.sha, gitCommitMessage: pullRequest.title },
                    { trigger: "push", triggeredBy: null },
                );
                return true;
            },
        );
        return deployed.filter(Boolean).length;
    }

    /**
     * Must be another Environment of the App's Project. Previews of the earlier choice are deleted; later pull request
     * events create new ones.
     */
    async saveSettings(appId: string, previewEnvironmentId: string | null) {
        const app = await dataAccess.client.app.findUniqueOrThrow({
            where: { id: appId },
            select: {
                sourceType: true,
                projectId: true,
                environmentId: true,
                previewEnvironmentId: true,
                previewSourceAppId: true,
            },
        });
        if (app.sourceType !== "GITHUB") throw new ServiceException("Previews need a GitHub source.");
        if (app.previewSourceAppId) throw new ServiceException("Previews follow their pull request.");
        if (previewEnvironmentId) await this.assertPreviewEnvironment(app, previewEnvironmentId);
        await appService.save({ id: appId, previewEnvironmentId });
        if (app.previewEnvironmentId === previewEnvironmentId) return;
        const previews = await dataAccess.client.app.findMany({
            where: { previewSourceAppId: appId, deletionStatus: null },
            select: { id: true },
        });
        await deletePreviews(previews);
    }

    /** Previews run unreviewed code with the Preview Environment's shared variables and Zeeli Vault values. */
    private async assertPreviewEnvironment(app: Pick<App, "projectId" | "environmentId">, environmentId: string) {
        if (environmentId === app.environmentId)
            throw new ServiceException(
                "Choose another Environment for previews. In the App's own Environment they would get its variables and reach its Apps.",
            );
        const environment = await dataAccess.client.environment.findFirst({
            where: { id: environmentId, projectId: app.projectId, type: { not: "PREVIEW" } },
            select: { type: true },
        });
        if (!environment) throw new ServiceException("Choose an Environment of this Project.");
        if (environment.type === "PRODUCTION")
            throw new ServiceException(
                "Choose an Environment that is not production. Previews run unreviewed code with its shared variables and Zeeli Vault.",
            );
    }

    private async findOrCreatePreview(source: PreviewSource, pullRequest: number, branch: string) {
        const environmentId = source.previewEnvironmentId;
        // Saving settings refuses this; a preview must never run beside its App.
        if (!environmentId || environmentId === source.environmentId) return null;
        const existing = await dataAccess.client.app.findUnique({
            where: {
                previewSourceAppId_previewPullRequest: {
                    previewSourceAppId: source.id,
                    previewPullRequest: pullRequest,
                },
            },
        });
        if (existing) {
            // A preview of an earlier Preview Environment is being deleted; the next event creates a new one.
            if (existing.deletionStatus || existing.environmentId !== environmentId) return null;
            if (existing.gitBranch !== branch) {
                await dataAccess.client.app.update({ where: { id: existing.id }, data: { gitBranch: branch } });
            }
            return existing;
        }
        const count = await dataAccess.client.app.count({
            where: { previewSourceAppId: source.id, deletionStatus: null },
        });
        if (count >= MAX_PREVIEWS) {
            console.log(
                `[Previews] ${source.name} already has ${count} previews. Skipping pull request #${pullRequest}.`,
            );
            return null;
        }

        const copied = Object.fromEntries(COPIED.map((key) => [key, source[key]])) as Pick<
            App,
            (typeof COPIED)[number]
        >;
        const preview = await dataAccess.client.app.create({
            // Basic auth passwords stay encrypted: their column values are copied as is.
            data: {
                ...copied,
                // Unreviewed code: only people signed in to Fastploy who can see the App reach it.
                protection: "TEAM",
                environmentId,
                name: `${source.name} · PR #${pullRequest}`,
                gitBranch: branch,
                autoDeploy: false,
                previewSourceAppId: source.id,
                previewPullRequest: pullRequest,
                appPorts: { create: source.appPorts.map(({ port, protocol }) => ({ port, protocol })) },
                appBasicAuths: {
                    // A password from fastploy.yaml comes from the preview's own variables when it deploys.
                    create: source.appBasicAuths.map(({ username, password, passwordVariable }) => ({
                        username,
                        password,
                        passwordVariable,
                    })),
                },
            },
        });
        await this.addGeneratedDomain(source, preview, source.domains, pullRequest);
        const project = await dataAccess.client.project.findUnique({
            where: { id: source.projectId },
            select: { organizationId: true },
        });
        if (project) liveChanges.publish({ topic: "organization", id: project.organizationId, kind: "apps" });
        return preview;
    }

    /** When the source App has a generated domain, its preview gets one too: pr-12-web.acme.<platform>. */
    private async addGeneratedDomain(
        source: Pick<App, "projectId">,
        preview: Pick<App, "id">,
        domains: { domainId: string | null; hostname: string; port: number }[],
        pullRequest: number,
    ) {
        const builtIn = domains.find(({ domainId }) => domainId === null);
        if (!builtIn) return;
        const label = `pr-${pullRequest}-${builtIn.hostname.split(".")[0]}`.slice(0, 63).replace(/-+$/, "");
        try {
            const { organizationId } = await dataAccess.client.project.findUniqueOrThrow({
                where: { id: source.projectId },
                select: { organizationId: true },
            });
            const { environment } = await dataAccess.client.app.findUniqueOrThrow({
                where: { id: preview.id },
                select: { environment: { select: { computeId: true } } },
            });
            const appDomain = await appDomainService.save(organizationId, {
                appId: preview.id,
                hostname: `${label}.${await generatedDomainService.computeDomain(environment.computeId)}`,
                pathPrefix: "/",
                port: builtIn.port,
            });
            await appDomainService.sync(appDomain.id);
        } catch (error) {
            console.warn(`[Previews] Could not add a generated domain for preview ${preview.id}.`, error);
        }
    }
}

const previewDeploymentService = new PreviewDeploymentService();
export default previewDeploymentService;

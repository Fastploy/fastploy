import crypto from "node:crypto";
import type { App, AppVolume, Prisma, Stack, StackDraft, StackMember } from "@prisma/client";
import * as z from "zod";
import { DEFAULT_FILE_PATH } from "@/shared/model/fastploy-file.model";
import { ConflictException, ServiceException } from "@/shared/model/service.exception.model";
import type {
    PublicStackService,
    SaveStackDraftInput,
    StackService as StackServiceModel,
    StackSpec,
    StackVolume,
} from "@/shared/model/stack.model";
import { commandLine } from "@/shared/utils/command-words.utils";
import dataAccess from "../adapters/db.client";
import appService from "../apps/app.service";
import backupPolicyService from "../backups/backup-policy.service";
import githubAppService from "../connections/github-app.service";
import appDeploymentService, { RESERVATION_TRANSACTION } from "../deployments/app-deployment.service";
import deploymentService from "../deployments/deployment.service";
import { stackOrigin } from "../deployments/deployment-origin.utils";
import appDomainService from "../domains/app-domain.service";
import { stackDeploymentSignal } from "../signals/stack-deployment.signal";
import { CryptoUtils } from "../utils/crypto.utils";
import { EnvVarUtils } from "../utils/env-var.utils";
import { liveChanges } from "../utils/live-changes.utils";
import composeAdapterService from "./compose-adapter.service";

type MaterializationStack = Pick<
    Stack,
    | "id"
    | "name"
    | "projectId"
    | "environmentId"
    | "organizationId"
    | "sourceType"
    | "configurationMode"
    | "githubAppInstallationId"
    | "githubRepositoryId"
    | "githubRepositoryOwner"
    | "githubRepositoryName"
    | "gitBranch"
>;

const BUSY_LIFECYCLE_STATUSES = ["DEPLOYING", "STARTING", "STOPPING", "RESTARTING", "DELETING"];

/**
 * A Compose service's entrypoint and command as one start command. A database's command runs through its image's
 * entrypoint (`runtime-spec.utils.ts` `commandOf`), so only its command counts.
 */
function memberStartCommand(service: StackServiceModel) {
    const command = service.arguments ?? (service.command.length ? service.command : null);
    const words = service.configuration ? (command ?? []) : [...(service.entrypoint ?? []), ...(command ?? [])];
    return words.length ? commandLine(words) : null;
}

class StackService {
    async assertProject(organizationId: string, projectId: string, targetId: string, deployment = false) {
        const target = deployment
            ? await dataAccess.client.stackDeployment.findFirst({
                  where: { id: targetId, stack: { organizationId, projectId } },
                  select: { id: true },
              })
            : await dataAccess.client.stack.findFirst({
                  where: { id: targetId, organizationId, projectId },
                  select: { id: true },
              });
        if (!target) throw new ServiceException("Stack not found in this Project.");
    }

    private async assertEnvironmentInProject(
        organizationId: string,
        input: Pick<SaveStackDraftInput, "environmentId" | "projectId">,
    ) {
        const environment = await dataAccess.client.environment.findFirst({
            where: { id: input.environmentId, projectId: input.projectId, organizationId },
            select: { id: true },
        });
        if (!environment) throw new ServiceException("Environment not found.");
    }

    async importCompose(organizationId: string, input: SaveStackDraftInput, importId: string) {
        const imported = await this.createImportedApps(organizationId, input, importId);
        await backupPolicyService.backUpNewApps(organizationId, imported.appIds);
        return imported;
    }

    private async createImportedApps(organizationId: string, input: SaveStackDraftInput, importId: string) {
        if (Buffer.byteLength(input.source.sourceYaml) > 256_000 || Buffer.byteLength(input.envFile) > 256_000)
            throw new ServiceException("Keep the Compose file and its variables under 256 KB each.");
        await this.assertEnvironmentInProject(organizationId, input);
        if (input.source.sourceType === "GITHUB")
            await githubAppService.assertRepositorySelection(organizationId, input.source);
        const analysis = await composeAdapterService.analyze(input.name, input.source.sourceYaml, input.envFile);
        const spec = analysis.spec;
        if (!spec || analysis.issues.some(({ severity }) => severity === "ERROR"))
            throw new ServiceException("Fix the problems in the Compose file, then import.");
        if (input.source.sourceType === "INLINE" && spec.services.some(({ build }) => build))
            throw new ServiceException(
                "Load the file from GitHub to import services that build: their Dockerfiles live in the repository.",
            );
        try {
            return await dataAccess.client.$transaction(
                async (tx) => {
                    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${importId}, 0))`;
                    // A repeated request must return the same resources after a lost response.
                    const existing = await tx.stack.findUnique({
                        where: { id: importId },
                        include: { members: true, drafts: { take: 1, orderBy: { createdAt: "desc" } } },
                    });
                    if (existing) {
                        if (
                            existing.organizationId !== organizationId ||
                            existing.projectId !== input.projectId ||
                            existing.environmentId !== input.environmentId ||
                            existing.configurationMode !== "IMPORTED"
                        )
                            throw new ServiceException(
                                "This import belongs to another Environment. Start it again here.",
                            );
                        const draft = existing.drafts[0];
                        if (
                            !draft ||
                            existing.name !== input.name ||
                            CryptoUtils.decrypt(draft.encryptedSourceYaml) !== input.source.sourceYaml ||
                            CryptoUtils.decrypt(draft.encryptedEnvFile) !== input.envFile
                        )
                            throw new ServiceException(
                                "This import already completed with different settings. Open its Apps in the Project.",
                            );
                        return { stackId: existing.id, appIds: existing.members.map(({ appId }) => appId) };
                    }
                    const named = await tx.stack.findFirst({
                        where: { environmentId: input.environmentId, name: input.name },
                        select: { id: true },
                    });
                    if (named)
                        throw new ServiceException(
                            `This Environment already has a Stack named ${input.name}. Choose another name.`,
                        );
                    const stack = await tx.stack.create({
                        data: {
                            id: importId,
                            organizationId,
                            projectId: input.projectId,
                            environmentId: input.environmentId,
                            ...this.stackSourceData(input),
                            configurationMode: "IMPORTED",
                            autoDeploy: false,
                        },
                    });
                    const members = await this.materializeMembers(tx, stack, spec);
                    await tx.stackDraft.create({
                        data: {
                            stackId: stack.id,
                            status: "READY",
                            encryptedSourceYaml: CryptoUtils.encrypt(input.source.sourceYaml),
                            encryptedEnvFile: CryptoUtils.encrypt(input.envFile),
                            encryptedSpec: CryptoUtils.encrypt(JSON.stringify(spec)),
                            issuesJson: analysis.issues,
                            sourceCommitSha: input.source.sourceType === "GITHUB" ? input.source.sourceCommitSha : null,
                            sourceContentHash: analysis.sourceContentHash,
                        },
                    });
                    return { stackId: stack.id, appIds: members.map(({ appId }) => appId) };
                },
                { timeout: 30_000 },
            );
        } finally {
            liveChanges.publish({ topic: "stack", id: importId, projectId: input.projectId });
            // Project cards and the Overview count the Project's Apps.
            liveChanges.publish({ topic: "organization", id: organizationId, kind: "apps" });
        }
    }

    /** A service without a port listens on the port chosen for it. */
    async publishServices(
        organizationId: string,
        stackId: string,
        stackName: string,
        services: PublicStackService[],
    ): Promise<{ serviceName: string; reason: string }[]> {
        if (services.length === 0) return [];
        const ports = new Map(services.map(({ name, port }) => [name, port]));
        const members = await dataAccess.client.stackMember.findMany({
            where: { stackId, serviceName: { in: [...ports.keys()] }, stack: { organizationId } },
            select: { appId: true, serviceName: true },
        });
        const failures: { serviceName: string; reason: string }[] = [];
        for (const { appId, serviceName } of members) {
            // Concurrent services of one Stack could pick the same label: the taken hostnames are read before the
            // insert.
            const reason = await this.publishService(organizationId, appId, stackName, ports.get(serviceName));
            if (reason) failures.push({ serviceName, reason });
        }
        return failures;
    }

    private async publishService(organizationId: string, appId: string, stackName: string, port?: number) {
        try {
            const route = await appDomainService.assignGeneratedDomain(organizationId, appId, stackName, port);
            return route ? undefined : "it has no port to route to";
        } catch (error) {
            if (error instanceof ServiceException) return error.message;
            console.error(`[Stacks] No public URL for ${appId}:`, error);
            return "the domain could not be saved";
        }
    }

    async getImportedConnections(organizationId: string, environmentId: string, allowedAppIds: string[]) {
        const groups = await dataAccess.client.stack.findMany({
            where: { organizationId, environmentId, configurationMode: "IMPORTED" },
            select: {
                members: {
                    select: { appId: true, serviceName: true, app: { select: { encryptedVariables: true } } },
                },
                drafts: { orderBy: { createdAt: "desc" }, take: 1, select: { encryptedSpec: true } },
            },
        });
        const allowed = new Set(allowedAppIds);
        return groups.flatMap(({ members: storedMembers, drafts }) => {
            const members = storedMembers.map(({ app, ...member }) => ({
                ...member,
                variableText: Object.values(EnvVarUtils.decrypt(app.encryptedVariables)).join("\n"),
            }));
            const spec = drafts[0]?.encryptedSpec
                ? (JSON.parse(CryptoUtils.decrypt(drafts[0].encryptedSpec)) as StackSpec)
                : undefined;
            return members
                .filter(({ appId }) => allowed.has(appId))
                .flatMap((source) => {
                    const dependencies = new Set(
                        spec?.services.find(({ name }) => name === source.serviceName)?.dependsOn,
                    );
                    return members
                        .filter((target) => {
                            if (target.appId === source.appId || !allowed.has(target.appId)) return false;
                            const escaped = target.serviceName.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
                            return (
                                dependencies.has(target.serviceName) ||
                                new RegExp(`(?:^|[=@/\\s])${escaped}(?=[:/\\s]|$)`).test(source.variableText)
                            );
                        })
                        .map((target) => ({ source: source.appId, target: target.appId }));
                });
        });
    }

    async getAllForProject(organizationId: string, projectId: string, environmentId?: string) {
        return dataAccess.client.stack.findMany({
            where: { organizationId, projectId, ...(environmentId ? { environmentId } : {}) },
            include: {
                drafts: { orderBy: { createdAt: "desc" }, take: 1, select: { status: true, updatedAt: true } },
                members: { select: { id: true, appId: true } },
                deployments: { orderBy: { createdAt: "desc" }, take: 1, select: { status: true } },
            },
            orderBy: { name: "asc" },
        });
    }

    async getAppMembership(organizationId: string, appId: string) {
        const membership = await dataAccess.client.stackMember.findFirst({
            where: { appId, stack: { organizationId, configurationMode: "FILE" } },
            select: {
                serviceName: true,
                managedFields: true,
                overriddenFields: true,
                stack: {
                    select: {
                        id: true,
                        name: true,
                        projectId: true,
                        environmentId: true,
                        githubRepositoryOwner: true,
                        githubRepositoryName: true,
                        gitBranch: true,
                        sourcePath: true,
                        previewsEnabled: true,
                    },
                },
            },
        });
        if (!membership) return undefined;
        const { stack } = membership;
        return {
            stackId: stack.id,
            stackName: stack.name,
            projectId: stack.projectId,
            environmentId: stack.environmentId,
            serviceName: membership.serviceName,
            managedFields: z.array(z.string()).parse(JSON.parse(membership.managedFields)),
            overriddenFields: z.array(z.string()).parse(JSON.parse(membership.overriddenFields)),
            fileUrl:
                stack.githubRepositoryOwner && stack.githubRepositoryName && stack.gitBranch
                    ? `https://github.com/${stack.githubRepositoryOwner}/${stack.githubRepositoryName}/blob/${stack.gitBranch}/${stack.sourcePath ?? DEFAULT_FILE_PATH}`
                    : undefined,
            previews: stack.previewsEnabled,
        };
    }

    /** The next push would undo a change here. Secrets and other variables stay editable. */
    async assertVariablesEditable(organizationId: string, appId: string, names: string[]) {
        const membership = await this.getAppMembership(organizationId, appId);
        const locked = (field: string) =>
            !!membership?.managedFields.includes(field) && !membership.overriddenFields.includes(field);
        const managed = names.filter((name) => locked(`env.${name}`));
        if (membership && managed.length)
            throw new ServiceException(
                `${managed.join(", ")} ${managed.length === 1 ? "is" : "are"} set by fastploy.yaml for ${membership.serviceName}. Change ${managed.length === 1 ? "it" : "them"} in the file.`,
            );
    }

    async createReleaseAndDeploy(organizationId: string, stackId: string, trigger = "MANUAL") {
        const stack = await this.releasableStack(organizationId, stackId);
        const draft = stack.drafts[0];
        if (!draft || draft.status === "INVALID") throw new ServiceException("Fix the Compose file before deploying.");
        const analysis = await composeAdapterService.analyze(
            stack.name,
            CryptoUtils.decrypt(draft.encryptedSourceYaml),
            CryptoUtils.decrypt(draft.encryptedEnvFile),
        );
        const spec = analysis.spec;
        if (!spec || analysis.issues.some((issue) => issue.severity === "ERROR"))
            throw new ServiceException(
                `Fix the Compose file before deploying. ${analysis.issues
                    .filter((issue) => issue.severity === "ERROR")
                    .map((issue) => issue.message)
                    .join(" ")}`,
            );
        return this.deployRelease(stack, draft, trigger, async (tx) => {
            const members = await tx.stackMember.findMany({ where: { stackId }, orderBy: { sortOrder: "asc" } });
            if (!members.length) throw new ServiceException("No Apps left to deploy. Import the file again.");
            const activeNames = new Set(members.map(({ serviceName }) => serviceName));
            const releaseSpec = {
                ...spec,
                services: spec.services
                    .filter(({ name }) => activeNames.has(name))
                    .map((service) => ({
                        ...service,
                        dependsOn: service.dependsOn.filter((name) => activeNames.has(name)),
                        dependencyConditions: Object.fromEntries(
                            Object.entries(service.dependencyConditions ?? {}).filter(([name]) =>
                                activeNames.has(name),
                            ),
                        ),
                    })),
            };
            return {
                spec: releaseSpec,
                members,
                healthyServices: releaseSpec.services.flatMap((service) =>
                    Object.entries(service.dependencyConditions ?? {})
                        .filter(([, condition]) => condition === "service_healthy")
                        .map(([name]) => name),
                ),
            };
        });
    }

    async releasableStack(organizationId: string, stackId: string) {
        const stack = await dataAccess.client.stack.findFirst({
            where: { id: stackId, organizationId },
            include: {
                drafts: { orderBy: { createdAt: "desc" }, take: 1 },
                deployments: { where: { status: { in: ["PENDING", "DEPLOYING"] } }, take: 1 },
            },
        });
        if (!stack) throw new ServiceException("Stack not found.");
        if (stack.desiredState === "STOPPED") throw new ServiceException("Start the Stack before deploying it.");
        if (stack.deployments.length)
            throw new ConflictException("A deployment is already running. Wait for it to finish.");
        if (BUSY_LIFECYCLE_STATUSES.includes(stack.lifecycleStatus)) {
            throw new ConflictException(`Wait for the Stack to finish ${stack.lifecycleStatus.toLowerCase()}.`);
        }
        return stack;
    }

    async busy(stackId: string) {
        const stack = await dataAccess.client.stack.findUnique({
            where: { id: stackId },
            select: {
                lifecycleStatus: true,
                deployments: { where: { status: { in: ["PENDING", "DEPLOYING"] } }, select: { id: true }, take: 1 },
            },
        });
        return !!stack && (stack.deployments.length > 0 || BUSY_LIFECYCLE_STATUSES.includes(stack.lifecycleStatus));
    }

    /** Members left out keep running what they run. */
    async deployRelease(
        stack: Pick<Stack, "id" | "organizationId" | "projectId" | "lifecycleStatus">,
        draft: Pick<
            StackDraft,
            "id" | "encryptedSourceYaml" | "encryptedEnvFile" | "sourceCommitSha" | "sourceContentHash"
        >,
        trigger: string,
        prepare: (tx: Prisma.TransactionClient) => Promise<{
            spec: StackSpec;
            members: Array<{ id: string; appId: string; serviceName: string }>;
            healthyServices?: string[];
            sourceCommitSha?: string | null;
            idempotencyKey?: string;
        }>,
    ) {
        let deployment: Awaited<ReturnType<StackService["createDeployment"]>>;
        try {
            deployment = await dataAccess.client.$transaction(async (tx) => {
                const claimed = await tx.stack.updateMany({
                    where: {
                        id: stack.id,
                        organizationId: stack.organizationId,
                        desiredState: "RUNNING",
                        lifecycleStatus: stack.lifecycleStatus,
                    },
                    data: { lifecycleStatus: "DEPLOYING", desiredState: "RUNNING", lifecycleError: null },
                });
                if (claimed.count !== 1)
                    throw new ConflictException(
                        "Another action on these Apps started first. Try again when it finishes.",
                    );
                const { spec, members, healthyServices, sourceCommitSha, idempotencyKey } = await prepare(tx);
                // The release version must be read after prepare has claimed the Stack.
                const latest = await tx.stackRelease.aggregate({
                    where: { stackId: stack.id },
                    _max: { version: true },
                });
                const release = await tx.stackRelease.create({
                    data: {
                        stackId: stack.id,
                        draftId: draft.id,
                        version: (latest._max.version ?? 0) + 1,
                        encryptedSourceYaml: draft.encryptedSourceYaml,
                        encryptedEnvFile: draft.encryptedEnvFile,
                        encryptedSpec: CryptoUtils.encrypt(JSON.stringify(spec)),
                        sourceCommitSha: draft.sourceCommitSha,
                        sourceContentHash: draft.sourceContentHash,
                    },
                });
                return this.createDeployment(tx, stack.id, release.id, members, trigger, {
                    sourceCommitSha,
                    healthyServices,
                    idempotencyKey,
                });
            }, RESERVATION_TRANSACTION);
        } catch (error) {
            await dataAccess.client.stack.updateMany({
                where: { id: stack.id, lifecycleStatus: stack.lifecycleStatus },
                data: {
                    lifecycleStatus: "ERROR",
                    lifecycleError: error instanceof Error ? error.message : String(error),
                },
            });
            throw error;
        }
        // The worker announces the deployment once it runs it.
        await stackDeploymentSignal.publish({ stackDeploymentId: deployment.id });
        return deployment;
    }

    async retryDeployment(organizationId: string, deploymentId: string) {
        const existing = await dataAccess.client.stackDeployment.findFirst({
            where: { id: deploymentId, stack: { organizationId } },
            include: { stack: true, release: true },
        });
        if (!existing) throw new ServiceException("Deployment not found.");
        if (existing.stack.desiredState === "STOPPED")
            throw new ServiceException("Start the Stack before retrying it.");
        if (existing.status !== "ERROR") throw new ServiceException("Only failed deployments can be retried.");
        if (
            BUSY_LIFECYCLE_STATUSES.includes(existing.stack.lifecycleStatus) &&
            existing.stack.lifecycleStatus !== "ERROR"
        ) {
            throw new ServiceException(`Wait for the Stack to finish ${existing.stack.lifecycleStatus.toLowerCase()}.`);
        }
        const activeDeployment = await dataAccess.client.stackDeployment.findFirst({
            where: { stackId: existing.stackId, status: { in: ["PENDING", "DEPLOYING"] } },
            select: { id: true },
        });
        if (activeDeployment) throw new ServiceException("A deployment is already running. Wait for it to finish.");
        const spec = this.decryptSpec(existing.release.encryptedSpec);
        if (!spec) throw new ServiceException("This deployment can't be retried. Deploy again instead.");
        const deployment = await dataAccess.client.$transaction(async (tx) => {
            const claimed = await tx.stack.updateMany({
                where: {
                    id: existing.stackId,
                    desiredState: "RUNNING",
                    lifecycleStatus: existing.stack.lifecycleStatus,
                },
                data: { lifecycleStatus: "DEPLOYING", desiredState: "RUNNING", lifecycleError: null },
            });
            if (claimed.count !== 1)
                throw new ServiceException("Another action on these Apps started first. Try again when it finishes.");
            const children = await tx.stackDeploymentApp.findMany({
                where: { stackDeploymentId: existing.id },
                select: { stackMember: true },
            });
            const members = children.map(({ stackMember }) => stackMember);
            if (!spec.services.some(({ name }) => members.some((member) => member.serviceName === name)))
                throw new ServiceException("An App in this deployment was removed. Deploy again instead.");
            return this.createDeployment(tx, existing.stackId, existing.releaseId, members, "RETRY", {
                retryFrom: existing.id,
            });
        }, RESERVATION_TRANSACTION);
        // The worker announces the deployment once it runs it.
        await stackDeploymentSignal.publish({ stackDeploymentId: deployment.id });
        return deployment;
    }

    async setAutoDeploy(organizationId: string, stackId: string, enabled: boolean) {
        const stack = await dataAccess.client.stack.findFirst({ where: { id: stackId, organizationId } });
        if (stack?.configurationMode === "IMPORTED")
            throw new ServiceException("Set deploy on push on each imported App.");
        if (!stack) throw new ServiceException("Stack not found.");
        try {
            return await dataAccess.client.stack.update({ where: { id: stackId }, data: { autoDeploy: enabled } });
        } finally {
            liveChanges.publish({ topic: "stack", id: stackId, projectId: stack.projectId });
        }
    }

    private stackSourceData(input: SaveStackDraftInput) {
        return {
            name: input.name,
            sourceType: input.source.sourceType,
            githubAppInstallationId: input.source.sourceType === "GITHUB" ? input.source.githubAppInstallationId : null,
            githubRepositoryId: input.source.sourceType === "GITHUB" ? input.source.githubRepositoryId : null,
            githubRepositoryOwner: input.source.sourceType === "GITHUB" ? input.source.githubRepositoryOwner : null,
            githubRepositoryName: input.source.sourceType === "GITHUB" ? input.source.githubRepositoryName : null,
            gitBranch: input.source.sourceType === "GITHUB" ? input.source.gitBranch : null,
            sourcePath: input.source.sourceType === "GITHUB" ? input.source.composePath : null,
        };
    }

    private decryptSpec(encrypted: string): StackSpec | undefined {
        const value = JSON.parse(CryptoUtils.decrypt(encrypted)) as StackSpec | null;
        return value ?? undefined;
    }

    private async createDeployment(
        tx: Prisma.TransactionClient,
        stackId: string,
        releaseId: string,
        members: Array<{ id: string; appId: string; serviceName: string }>,
        trigger: string,
        options: {
            retryFrom?: string;
            sourceCommitSha?: string | null;
            healthyServices?: string[];
            idempotencyKey?: string;
        } = {},
    ) {
        const children = [];
        const healthyServices = new Set(options.healthyServices);
        const origin = stackOrigin(trigger);
        for (const member of [...members].sort((a, b) => a.appId.localeCompare(b.appId))) {
            const deploymentId = crypto.randomUUID();
            if (options.retryFrom) {
                // In appId order so concurrent Stack deploys lock Apps in the same order.
                const previous = await tx.stackDeploymentApp.findFirst({
                    where: { stackDeploymentId: options.retryFrom, appId: member.appId },
                });
                if (!previous)
                    throw new ServiceException("The original deployment of this App is gone. Deploy again instead.");
                await appDeploymentService.reserveRetryInTransaction(
                    tx,
                    member.appId,
                    previous.deploymentId,
                    deploymentId,
                    origin,
                );
            } else {
                // Not forced: a build of the same commit and build inputs is reused, also another Environment's.
                await appDeploymentService.reserveInTransaction(
                    tx,
                    member.appId,
                    deploymentId,
                    false,
                    origin,
                    async (client) => {
                        const app = await appService.getExtendedForSnapshot(member.appId, client);
                        await deploymentService.validateDeployment(app);
                        if (
                            healthyServices.has(member.serviceName) &&
                            !app.healthCheckCommand &&
                            !app.healthChechHttpGetPath &&
                            !app.healthCheckTcpPort
                        )
                            throw new ServiceException(
                                `${member.serviceName} needs a Health Check because another service waits for it to be healthy.`,
                            );
                        return app;
                    },
                );
                if (options.sourceCommitSha || trigger === "ROLLBACK")
                    await tx.appDeployment.update({
                        where: { id: deploymentId },
                        data: {
                            ...(options.sourceCommitSha && { gitCommitHash: options.sourceCommitSha }),
                            ...(trigger === "ROLLBACK" && {
                                ...(await builtImage(tx, member.appId, options.sourceCommitSha)),
                            }),
                        },
                    });
            }
            children.push({
                stackMemberId: member.id,
                appId: member.appId,
                deploymentId,
                sortOrder: members.indexOf(member),
            });
        }
        return tx.stackDeployment.create({
            data: {
                stackId,
                releaseId,
                trigger,
                idempotencyKey: options.idempotencyKey,
                apps: {
                    create: children,
                },
            },
        });
    }

    private memberSourceData(stack: MaterializationStack, service: StackServiceModel) {
        if (service.build)
            return {
                sourceType: "GITHUB",
                buildMethod: "DOCKERFILE",
                containerImageSource: service.image ?? null,
                gitUrl: `https://github.com/${stack.githubRepositoryOwner}/${stack.githubRepositoryName}.git`,
                gitBranch: stack.gitBranch,
                githubAppInstallationId: stack.githubAppInstallationId,
                githubRepositoryId: stack.githubRepositoryId,
                githubRepositoryOwner: stack.githubRepositoryOwner,
                githubRepositoryName: stack.githubRepositoryName,
                dockerfilePath: service.build.dockerfile ?? "./Dockerfile",
                dockerBuildContext: service.build.context,
                dockerBuildTarget: service.build.target ?? null,
                dockerBuildArgs: JSON.stringify(service.build.args ?? {}),
            };
        return {
            sourceType: "CONTAINER",
            buildMethod: "AUTOMATIC",
            containerImageSource: service.image ?? null,
            gitUrl: null,
            gitBranch: null,
            githubAppInstallationId: null,
            githubRepositoryId: null,
            githubRepositoryOwner: null,
            githubRepositoryName: null,
            dockerfilePath: "./Dockerfile",
            dockerBuildContext: null,
            dockerBuildTarget: null,
            dockerBuildArgs: "{}",
        };
    }

    private memberAppData(
        stack: MaterializationStack,
        service: StackServiceModel,
        existing?: Pick<StackMember, "appId"> & { app: Pick<App, "name"> },
    ) {
        return {
            ...(existing ? { id: existing.appId } : {}),
            name: existing?.app.name ?? service.name,
            projectId: stack.projectId,
            environmentId: stack.environmentId,
            ...(service.configuration ?? { appType: "APP", replicas: service.replicas }),
            ...this.memberSourceData(stack, service),
            variables: service.environment,
            startCommand: memberStartCommand(service),
        };
    }

    private async materializeMembers(tx: Prisma.TransactionClient, stack: MaterializationStack, spec: StackSpec) {
        const existingMembers = await tx.stackMember.findMany({ where: { stackId: stack.id }, include: { app: true } });
        await appDeploymentService.withMutableApps(
            existingMembers.map((member) => member.appId),
            async () => undefined,
            tx,
        );
        const desiredNames = new Set(spec.services.map(({ name }) => name));
        const removed = existingMembers.filter(({ serviceName }) => !desiredNames.has(serviceName));
        if (removed.length) {
            throw new ServiceException(
                `The file no longer has ${removed.map(({ serviceName }) => serviceName).join(", ")}. Delete those Apps first, then deploy.`,
            );
        }
        const collisions = await tx.stackMember.findMany({
            where: {
                stackId: { not: stack.id },
                serviceName: { in: [...desiredNames] },
                stack: { environmentId: stack.environmentId },
            },
            select: { serviceName: true },
        });
        if (collisions.length) {
            throw new ServiceException(
                `${collisions.map(({ serviceName }) => serviceName).join(", ")} is already used as a Private address in this Environment. Rename the service.`,
            );
        }
        const sharedVolumeCounts = new Map<string, number>();
        for (const item of spec.services.flatMap((service) => service.volumes)) {
            sharedVolumeCounts.set(item.source, (sharedVolumeCounts.get(item.source) ?? 0) + 1);
        }
        const baseVolumes = await this.persistedVolumeOwners(tx, existingMembers);
        const members: StackMember[] = [];
        for (const [index, service] of spec.services.entries()) {
            const existing = existingMembers.find(({ serviceName }) => serviceName === service.name);
            const data = this.memberAppData(stack, service, existing);
            // Later services read the Volume owners earlier ones add to baseVolumes.
            const savedApp = await appService.save(data, false, tx, { source: "stack" });
            // An import hands its Apps to the dashboard, so it manages no field.
            const managedFields = "[]";
            const member = existing
                ? await tx.stackMember.update({ where: { id: existing.id }, data: { sortOrder: index, managedFields } })
                : await tx.stackMember.create({
                      data: {
                          stackId: stack.id,
                          serviceName: service.name,
                          appId: savedApp.id,
                          sortOrder: index,
                          managedFields,
                      },
                  });
            await this.reconcilePorts(tx, savedApp.id, service);
            await this.reconcileVolumes(tx, savedApp.id, service, sharedVolumeCounts, baseVolumes);
            await tx.appVolume.updateMany({ where: { appId: savedApp.id }, data: { stackVolumeName: null } });
            members.push(member);
        }
        await this.reconcileMemberNetworks(tx, spec, members);
        return members;
    }

    private async reconcileMemberNetworks(tx: Prisma.TransactionClient, spec: StackSpec, members: StackMember[]) {
        for (const [index, service] of spec.services.entries()) {
            if (!service.networks) continue;
            const peers = spec.services.flatMap((other, otherIndex) =>
                other.networks?.some((network) => service.networks?.includes(network))
                    ? [members[otherIndex].appId]
                    : [],
            );
            // One at a time: the interactive transaction is one connection.
            await appService.save(
                {
                    id: members[index].appId,
                    networkPolicyPeerAppIds: JSON.stringify(peers),
                    outboundTraffic: service.internalNetwork
                        ? "ENVIRONMENT_ONLY"
                        : (service.configuration?.outboundTraffic ?? "ALLOW_ALL"),
                },
                false,
                tx,
                { source: "stack" },
            );
        }
    }

    private async persistedVolumeOwners(tx: Prisma.TransactionClient, existingMembers: Pick<StackMember, "appId">[]) {
        const baseVolumes = new Map<string, string>();
        const persistedVolumes = await tx.appVolume.findMany({
            where: { appId: { in: existingMembers.map((member) => member.appId) }, stackVolumeName: { not: null } },
        });
        for (const volume of persistedVolumes) {
            if (!volume.stackVolumeName) continue;
            const base = volume.sharedVolumeId ?? volume.id;
            const previous = baseVolumes.get(volume.stackVolumeName);
            if (previous && previous !== base)
                throw new ServiceException(
                    `Volume ${volume.stackVolumeName} is shared by Apps with different data. Detach the shared Volume, then deploy.`,
                );
            baseVolumes.set(volume.stackVolumeName, base);
        }
        return baseVolumes;
    }

    private async reconcilePorts(tx: Prisma.TransactionClient, appId: string, service: StackServiceModel) {
        // Routes take an App's first port by creation time, so the ports keep the order the service lists them.
        const now = Date.now();
        await tx.appPort.createMany({
            data: service.ports.map(({ target, protocol }, index) => ({
                appId,
                port: target,
                protocol,
                createdAt: new Date(now + index),
            })),
            skipDuplicates: true,
        });
    }

    private validateVolumeChange(volume: StackVolume, found: AppVolume | undefined) {
        if (found?.stackVolumeName && found.stackVolumeName !== volume.source)
            throw new ServiceException(
                `Keep the Volume mounted at ${volume.target}: switching it to another Volume would lose its data.`,
            );
        if (found && volume.size !== undefined && volume.size < found.size)
            throw new ServiceException("Volumes can't shrink. Keep the current size or make it larger.");
    }

    private volumeData(
        volume: StackVolume,
        found: AppVolume | undefined,
        isShared: boolean,
        baseVolumeId: string | undefined,
        replicas: number,
    ) {
        const data = {
            stackVolumeName: volume.source,
            size: volume.size ?? found?.size ?? 1_024,
            readOnly: volume.readOnly,
            sharedAccess: isShared || (found?.sharedAccess ?? replicas > 1),
            shareWithOtherApps: isShared,
            sharedVolumeId: baseVolumeId === found?.id ? null : (baseVolumeId ?? null),
        };
        return data;
    }

    private async reconcileVolumes(
        tx: Prisma.TransactionClient,
        appId: string,
        service: StackServiceModel,
        sharedCounts: Map<string, number>,
        baseVolumes: Map<string, string>,
    ) {
        const existing = await tx.appVolume.findMany({ where: { appId } });
        const desiredTargets = new Set(service.volumes.map(({ target }) => target));
        const removed = existing.filter(
            ({ stackVolumeName, containerMountPath }) => stackVolumeName && !desiredTargets.has(containerMountPath),
        );
        if (removed.length)
            throw new ServiceException(
                `${service.name} would lose a Volume. Delete the Volume from the App first, then deploy.`,
            );
        for (const volume of service.volumes) {
            const found = existing.find(({ containerMountPath }) => containerMountPath === volume.target);
            this.validateVolumeChange(volume, found);
            const isShared = (sharedCounts.get(volume.source) ?? 0) > 1;
            const baseVolumeId = baseVolumes.get(volume.source);
            const data = this.volumeData(
                volume,
                found,
                isShared,
                baseVolumeId,
                service.configuration?.replicas ?? service.replicas,
            );
            const saved = found
                ? // Runs on the one interactive transaction connection, and a later Volume of the same source reads the id an earlier one adds to baseVolumes
                  await tx.appVolume.update({ where: { id: found.id }, data })
                : await tx.appVolume.create({ data: { appId, containerMountPath: volume.target, ...data } });
            if (!baseVolumeId) baseVolumes.set(volume.source, saved.id);
        }
    }
}

/** Runs that image while the registry has it, instead of building the commit again. */
async function builtImage(tx: Prisma.TransactionClient, appId: string, gitCommitHash?: string | null) {
    if (!gitCommitHash) return undefined;
    const earlier = await tx.appDeployment.findFirst({
        where: { appId, gitCommitHash, status: "APPLIED", buildDigest: { not: null } },
        orderBy: { createdAt: "desc" },
        select: { buildJobName: true, buildDigest: true },
    });
    return earlier ?? undefined;
}

const stackService = new StackService();
export default stackService;

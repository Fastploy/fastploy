import { type App, type Environment, Prisma, type StackDraft } from "@prisma/client";
import type { CreateEnvironmentModel } from "@/shared/model/environment.model";
import { ServiceException } from "@/shared/model/service.exception.model";
import { ResourceNameUtils } from "@/shared/utils/resource-name.utils";
import dataAccess from "../adapters/db.client";
import { EnvVarUtils } from "../utils/env-var.utils";
import { liveChanges } from "../utils/live-changes.utils";
import environmentService from "./environment.service";

/**
 * The App settings a duplicate takes over as they are: how it builds, starts, sizes, checks and protects itself, and
 * its variables. `NOT_COPIED` names every other column with its reason, and a unit test fails on a column in neither,
 * so a column added later is copied or left out on purpose.
 */
export const COPIED = [
    "name",
    "appType",
    "iconSource",
    "templateName",
    "projectId",
    "sourceType",
    "buildMethod",
    "containerImageSource",
    "containerRegistryConnectionId",
    "containerRegistryUsername",
    "containerRegistryPassword",
    "entrypoint",
    "startCommand",
    "preDeployCommand",
    "preDeployBackup",
    "securityContextRunAsUser",
    "securityContextRunAsGroup",
    "securityContextFsGroup",
    "securityContextPrivileged",
    "gitUrl",
    "gitBranch",
    "gitConnectionId",
    "githubAppInstallationId",
    "githubRepositoryId",
    "githubRepositoryOwner",
    "githubRepositoryName",
    "gitUsername",
    "gitToken",
    "dockerfilePath",
    "dockerBuildContext",
    "dockerBuildTarget",
    "dockerBuildArgs",
    "rootDirectory",
    "buildVariableNames",
    "deployTrigger",
    "watchPaths",
    "encryptedPreviewVariables",
    "replicas",
    "desiredState",
    "encryptedVariables",
    "vaultSelection",
    "vaultKeys",
    "autoscalingEnabled",
    "autoscalingMinReplicas",
    "autoscalingMaxReplicas",
    "autoscalingCpuUtilization",
    "availabilityMode",
    "memoryReservation",
    "memoryLimit",
    "cpuReservation",
    "cpuLimit",
    "inboundTraffic",
    "outboundTraffic",
    "protection",
    "rateLimit",
    "rateLimitAverage",
    "rateLimitPeriod",
    "rateLimitBurst",
    "rateLimitConcurrent",
    "allowedAddresses",
    "securityHeaders",
    "postgresMajor",
    "postgresExtensions",
    "connectionPooling",
    "connectionPoolSize",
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

export const NOT_COPIED = {
    id: "every copy is an App of its own",
    environmentId: "the copy lives in the new Environment",
    networkPolicyPeerAppIds: "names Apps of the source Environment, so it is mapped to their copies",
    autoDeploy: "off: a push to the branch would deploy the copies with the source's variables",
    previewEnvironmentId: "a preview must not run beside its App, and the new Environment may be the one chosen",
    chosenServerId: "the new Environment may run on another Compute, whose Servers it doesn't name",
    previewSourceAppId: "previews are not copied",
    previewPullRequest: "previews are not copied",
    stoppedAt: "the copy has never run",
    liveReplicas: "the copy has never run",
    vaultDigest: "the copy has no Deployment to compare Zeeli Vault values with",
    vaultDigestVersion: "the copy has no Deployment to compare Zeeli Vault values with",
    deployHookIdHash: "a Deploy hook URL deploys one App; the copy makes its own",
    publicDomain: "a domain is unique; the copy turns public access on for itself",
    deletionStatus: "Apps being deleted are not copied",
    deletionError: "Apps being deleted are not copied",
    deletionAttempts: "Apps being deleted are not copied",
    deletionRequestedAt: "Apps being deleted are not copied",
    deletionStartedAt: "Apps being deleted are not copied",
    createdAt: "the copy is new",
    updatedAt: "the copy is new",
} as const satisfies Partial<Record<keyof App, string>>;

const sourceInclude = {
    appPorts: true,
    appVolumes: true,
    appFileMounts: true,
    cronJobs: true,
    appBasicAuths: true,
    plannedExtensions: true,
    appGitSshKey: true,
} as const satisfies Prisma.AppInclude;

type SourceApp = Prisma.AppGetPayload<{ include: typeof sourceInclude }>;
type Client = Prisma.TransactionClient;

/** Large Environments copy many rows in one transaction; it must not end at Prisma's 5-second default. */
const COPY_TRANSACTION = { timeout: 60_000 } as const;

/**
 * Duplicates an Environment: its Apps with their settings, variables, ports, Volumes (empty), file mounts, cron jobs
 * and logins, its Stacks and its shared variables. Nothing that ran or must stay unique comes along: no data, no
 * Deployments, domains, public ports, Backups or Zeeli Vault link. The copies start as new Apps with auto-deploy off,
 * Stacks too, so they deploy when someone deploys them and never on a push to the branch they share with the source.
 */
class EnvironmentCopyService {
    async duplicate(
        organizationId: string,
        projectId: string,
        sourceEnvironmentId: string,
        input: Omit<CreateEnvironmentModel, "copyFromEnvironmentId">,
    ): Promise<Environment> {
        const source = await dataAccess.client.environment.findFirst({
            where: { id: sourceEnvironmentId, organizationId, projectId, deletionRequestedAt: null },
            select: { id: true, projectId: true },
        });
        if (!source) throw new ServiceException("Environment not found.");
        try {
            return await dataAccess.client.$transaction(async (tx) => {
                const environment = await environmentService.create(organizationId, source.projectId, input, tx);
                await this.copyInto(tx, source.id, environment.id);
                return environment;
            }, COPY_TRANSACTION);
        } finally {
            liveChanges.publish({ topic: "organization", id: organizationId, kind: "projects" });
        }
    }

    private async copyInto(tx: Client, sourceId: string, targetId: string) {
        const apps = await tx.app.findMany({
            where: { environmentId: sourceId, deletionStatus: null, previewSourceAppId: null },
            include: sourceInclude,
            orderBy: { createdAt: "asc" },
        });
        const appIds = new Map<string, string>();
        for (const app of apps) appIds.set(app.id, (await tx.app.create({ data: this.appData(app, targetId) })).id);
        const relink = privateNameRewrite(appIds);
        await this.relinkApps(tx, apps, appIds, relink);
        await this.copyVolumes(tx, apps, appIds);
        await this.copyStacks(tx, sourceId, targetId, appIds);
        const shared = await tx.environmentVariables.findUnique({ where: { environmentId: sourceId } });
        if (shared) {
            await tx.environmentVariables.create({
                data: { environmentId: targetId, encryptedVariables: relink(shared.encryptedVariables) as string },
            });
        }
    }

    private appData(app: SourceApp, environmentId: string): Prisma.AppUncheckedCreateInput {
        const copied = Object.fromEntries(COPIED.map((key) => [key, app[key]])) as Pick<App, (typeof COPIED)[number]>;
        return {
            ...copied,
            id: ResourceNameUtils.toAppId(app.name),
            environmentId,
            autoDeploy: false,
            appPorts: { create: app.appPorts.map(({ port, protocol }) => ({ port, protocol })) },
            appFileMounts: {
                create: app.appFileMounts.map(({ containerMountPath, content }) => ({ containerMountPath, content })),
            },
            cronJobs: {
                create: app.cronJobs.map(({ name, schedule, command, enabled, timeoutMinutes }) => ({
                    name,
                    schedule,
                    command,
                    enabled,
                    timeoutMinutes,
                })),
            },
            appBasicAuths: {
                // Passwords stay encrypted: their column values are copied as they are.
                create: app.appBasicAuths.map(({ username, password, passwordVariable }) => ({
                    username,
                    password,
                    passwordVariable,
                })),
            },
            plannedExtensions: { create: app.plannedExtensions.map(({ name }) => ({ name })) },
            // The Git host already trusts this key for the repository.
            appGitSshKey: app.appGitSshKey
                ? {
                      create: {
                          publicKey: app.appGitSshKey.publicKey,
                          encryptedPrivateKey: app.appGitSshKey.encryptedPrivateKey,
                      },
                  }
                : undefined,
        };
    }

    /**
     * What names Apps by ID points at the copies: Traffic rule peers, and the private names (`svc-<appId>`) in
     * variables, which would otherwise reach the source Environment's Apps.
     */
    private async relinkApps(
        tx: Client,
        apps: SourceApp[],
        appIds: Map<string, string>,
        relink: (encrypted: string | null) => string | null,
    ) {
        for (const app of apps) {
            const peers = app.networkPolicyPeerAppIds
                ? JSON.stringify(
                      (JSON.parse(app.networkPolicyPeerAppIds) as string[]).flatMap((peer) => {
                          const copy = appIds.get(peer);
                          return copy ? [copy] : [];
                      }),
                  )
                : null;
            await tx.app.update({
                where: { id: appIds.get(app.id) },
                data: {
                    networkPolicyPeerAppIds: peers,
                    encryptedVariables: relink(app.encryptedVariables),
                    encryptedPreviewVariables: relink(app.encryptedPreviewVariables),
                },
            });
        }
    }

    /** Empty Volumes of the same size and mount path; a Volume shared from another App is shared from its copy. */
    private async copyVolumes(tx: Client, apps: SourceApp[], appIds: Map<string, string>) {
        const volumes = apps.flatMap((app) => app.appVolumes.map((volume) => ({ ...volume, appId: app.id })));
        const volumeIds = new Map<string, string>();
        // A base Volume comes before the Volumes that share it.
        const ordered = [...volumes].sort(
            (a, b) => Number(a.sharedVolumeId !== null) - Number(b.sharedVolumeId !== null),
        );
        for (const volume of ordered) {
            const sharedVolumeId = volume.sharedVolumeId ? volumeIds.get(volume.sharedVolumeId) : null;
            if (volume.sharedVolumeId && !sharedVolumeId) continue;
            const copy = await tx.appVolume.create({
                data: {
                    appId: appIds.get(volume.appId) as string,
                    containerMountPath: volume.containerMountPath,
                    size: volume.size,
                    maxSize: volume.maxSize,
                    sharedAccess: volume.sharedAccess,
                    shareWithOtherApps: volume.shareWithOtherApps,
                    sharedVolumeId,
                    stackVolumeName: volume.stackVolumeName,
                    readOnly: volume.readOnly,
                },
            });
            volumeIds.set(volume.id, copy.id);
        }
    }

    /**
     * A Stack keeps its copied Apps together, with its newest draft: the Compose file an imported Stack deploys and
     * reads its dependencies from, or a fastploy.yaml Stack's file, whose plan the Environment's own revision makes
     * stale until it is planned again. A fastploy.yaml Stack follows the same file and branch, without auto-deploy.
     */
    private async copyStacks(tx: Client, sourceId: string, targetId: string, appIds: Map<string, string>) {
        const stacks = await tx.stack.findMany({
            where: { environmentId: sourceId, previewSourceStackId: null },
            include: { members: true, drafts: { orderBy: { createdAt: "desc" }, take: 1 } },
        });
        for (const stack of stacks) {
            const members = stack.members.flatMap((member) => {
                const appId = appIds.get(member.appId);
                if (!appId) return [];
                const { serviceName, sortOrder, managedFields, overriddenFields, fileImage } = member;
                return [{ appId, serviceName, sortOrder, managedFields, overriddenFields, fileImage }];
            });
            await tx.stack.create({
                data: {
                    organizationId: stack.organizationId,
                    projectId: stack.projectId,
                    environmentId: targetId,
                    name: stack.name,
                    configurationMode: stack.configurationMode,
                    sourceType: stack.sourceType,
                    autoDeploy: false,
                    desiredState: stack.desiredState,
                    githubAppInstallationId: stack.githubAppInstallationId,
                    githubRepositoryId: stack.githubRepositoryId,
                    githubRepositoryOwner: stack.githubRepositoryOwner,
                    githubRepositoryName: stack.githubRepositoryName,
                    gitBranch: stack.gitBranch,
                    sourcePath: stack.sourcePath,
                    members: { create: members },
                    drafts: { create: stack.drafts.map(draftData) },
                },
            });
        }
    }
}

function draftData(draft: StackDraft): Prisma.StackDraftCreateWithoutStackInput {
    const { id: _id, stackId: _stackId, createdAt: _createdAt, updatedAt: _updatedAt, ...copied } = draft;
    return { ...copied, issuesJson: draft.issuesJson ?? Prisma.JsonNull, planJson: draft.planJson ?? Prisma.JsonNull };
}

/**
 * Rewrites the source Apps' private names (ResourceNameUtils.toPrivateDomain: `svc-<appId>`, and `svc-pgb-<appId>` for a
 * database's connection pooler) to their copies' in encrypted variables.
 */
function privateNameRewrite(appIds: Map<string, string>) {
    if (appIds.size === 0) return (encrypted: string | null) => encrypted;
    const escaped = [...appIds.keys()].map((id) => id.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"));
    const prefix = ResourceNameUtils.toPrivateDomain("");
    const names = new RegExp(`\\b(${prefix}(?:pgb-)?)(${escaped.join("|")})(?![a-z0-9-])`, "g");
    return (encrypted: string | null) => {
        if (!encrypted) return encrypted;
        const variables = EnvVarUtils.decrypt(encrypted);
        let changed = false;
        const next = Object.fromEntries(
            Object.entries(variables).map(([name, value]) => {
                const rewritten = value.replace(names, (_, name: string, id: string) => {
                    changed = true;
                    return `${name}${appIds.get(id)}`;
                });
                return [name, rewritten];
            }),
        );
        return changed ? EnvVarUtils.encrypt(next) : encrypted;
    };
}

const environmentCopyService = new EnvironmentCopyService();
export default environmentCopyService;

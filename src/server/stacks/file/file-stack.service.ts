import { createHash } from "node:crypto";
import type { Prisma, Stack, StackDraft } from "@prisma/client";
import { deploymentStage } from "@/shared/model/deployment-info.model";
import { DEFAULT_FILE_PATH } from "@/shared/model/fastploy-file.model";
import { type FilePlan, filePlanZodModel, planIsSafe, type ServicePlan } from "@/shared/model/fastploy-plan.model";
import type { FileOverride, FileStackWorkspaceModel } from "@/shared/model/file-stack.model";
import { ConflictException, ServiceException } from "@/shared/model/service.exception.model";
import { repositoryPathZodModel, type StackSpec } from "@/shared/model/stack.model";
import type { FileStackSummary, StackDeploymentStatus } from "@/shared/model/stack-api.model";
import { mapConcurrent } from "@/shared/utils/concurrency.utils";
import { parseFastployFile, servicesForEnvironment } from "@/shared/utils/fastploy-file.utils";
import dataAccess from "../../adapters/db.client";
import { GitHubRequestError } from "../../adapters/github-app.adapter";
import appService from "../../apps/app.service";
import appVariablesService from "../../apps/app-variables.service";
import exposureAddressService, { type ExposedApp, type ExposureAddress } from "../../apps/exposure-address.service";
import publicDatabaseService from "../../apps/public-database.service";
import { publicAddress } from "../../apps/public-database.utils";
import { buildInputFolders } from "../../builds/build-workspace.constants";
import { entranceAddresses } from "../../compute/entrance.utils";
import githubAppService, { type GitHubRepositorySelection } from "../../connections/github-app.service";
import objectStorageConnectionService from "../../connections/object-storage-connection.service";
import imagePullService from "../../deployments/image-pull.service";
import { newestDeployments } from "../../deployments/newest-deployment.utils";
import projectDeploymentService from "../../deployments/project-deployment.service";
import { reachesCompute, resolveDnsTarget } from "../../domains/dns-target.utils";
import domainService from "../../domains/domain.service";
import netConfigService from "../../runtime/net-config.service";
import { CryptoUtils } from "../../utils/crypto.utils";
import { liveChanges } from "../../utils/live-changes.utils";
import stackService from "../stack.service";
import fileApplyService from "./file-apply.service";
import { type DesiredService, desiredServices, FileServiceError } from "./file-desired-state.utils";
import { exportService } from "./file-export.service";
import { overrideValues } from "./file-patch.utils";
import {
    type CurrentService,
    chosenImages,
    type ImageChoice,
    planOrphan,
    planService,
    runningCommit,
    type TakenPorts,
    withDeployedImages,
    withImageCheck,
    withPublicPorts,
} from "./file-plan.utils";
import { planCheck } from "./file-plan-check.utils";
import fileStateService from "./file-state.service";

const appDomainSelect = {
    select: { hostname: true, pathPrefix: true, domainId: true, status: true, statusMessage: true },
    orderBy: { createdAt: "asc" },
} as const;
type AppDomainRow = {
    hostname: string;
    pathPrefix: string;
    domainId: string | null;
    status: string;
    statusMessage: string | null;
};
const appDomainUrl = ({ hostname, pathPrefix }: Pick<AppDomainRow, "hostname" | "pathPrefix">) =>
    `https://${hostname}${pathPrefix === "/" ? "" : pathPrefix}`;
/** `pending` only while Fastploy itself still works on it; a custom domain waiting for its owner's DNS is not. */
const appSelect = {
    id: true,
    appType: true,
    environmentId: true,
    environment: { select: { computeId: true } },
    domains: appDomainSelect,
    publicDomain: true,
    connectionPooling: true,
    publicPorts: {
        select: { port: true, publicPort: true, protocol: true, keepClientAddress: true },
        orderBy: [{ publicPort: "asc" }, { protocol: "asc" }],
    },
} satisfies Prisma.AppSelect;
type AddressedApp = ExposedApp & {
    appType: string;
    domains: AppDomainRow[];
    publicDomain: string | null;
    connectionPooling: boolean;
};
function databaseUrl(app: AddressedApp) {
    const endpoint = publicDatabaseService.endpoint(app);
    return endpoint ? [publicAddress(app.appType, endpoint)] : [];
}
const appAddresses = (app: AddressedApp, exposures: Map<string, ExposureAddress[]>) => [
    ...app.domains.map(domainAddress),
    ...databaseUrl(app).map((url) => ({ url, status: "ACTIVE", message: null, pending: false })),
    ...(exposures.get(app.id) ?? []),
];
const appUrls = (app: AddressedApp, exposures: Map<string, ExposureAddress[]>) =>
    appAddresses(app, exposures).map(({ url }) => url);
/** A database's own exposures sit behind its public address, which lists it already. */
const exposedApps = (apps: AddressedApp[]) =>
    exposureAddressService.forApps(apps.filter(({ appType }) => appType === "APP"));

const domainAddress = (appDomain: AppDomainRow) => ({
    url: appDomainUrl(appDomain),
    status: appDomain.status,
    message: appDomain.statusMessage,
    pending:
        appDomain.status === "ISSUING_CERTIFICATE" ||
        appDomain.status === "WAITING_FOR_DEPLOYMENT" ||
        (appDomain.status === "PENDING_DNS" && appDomain.domainId === null),
});

/** What the Stack page's rows say of each App: where it answers, what it runs, and its Volumes. */
const memberAppSelect = {
    name: true,
    appType: true,
    containerImageSource: true,
    domains: { select: { hostname: true }, orderBy: { createdAt: "asc" }, take: 1 },
    appVolumes: { select: { id: true, containerMountPath: true, stackVolumeName: true, size: true } },
    deployments: {
        where: { status: "APPLIED" },
        orderBy: { sequence: "desc" },
        take: 1,
        select: { gitCommitHash: true },
    },
} satisfies Prisma.AppSelect;

type LinkFileInput = GitHubRepositorySelection & {
    projectId: string;
    environmentId: string;
    gitBranch: string;
    sourcePath?: string;
    /** Merging a pull request is the review. */
    autoDeploy?: boolean;
};

type FileStack = Stack & {
    environment: { name: string; slug: string; type: string; zeeliVaultLink: { environmentId: string } | null };
};

type ApplyResult = { stackDeploymentId?: string; waitingForSecrets: boolean; changed: string[] };

/**
 * A push plans; the plan applies through the dashboard's own services and deploys what changed, in dependency order.
 */
class FileStackService {
    /** Plans it once, without applying. */
    async link(organizationId: string, input: LinkFileInput) {
        const environment = await dataAccess.client.environment.findFirst({
            where: { id: input.environmentId, projectId: input.projectId, organizationId },
            select: {
                id: true,
                name: true,
                stacks: { where: { configurationMode: "FILE" }, select: { id: true } },
            },
        });
        if (!environment) throw new ServiceException("Environment not found.");
        if (environment.stacks.length)
            throw new ServiceException(`${environment.name} already follows a fastploy.yaml. Unlink it first.`);
        const sourcePath = repositoryPathZodModel.safeParse(input.sourcePath?.trim() || DEFAULT_FILE_PATH);
        if (!sourcePath.success) throw new ServiceException(sourcePath.error.issues[0].message);
        await githubAppService.assertRepositorySelection(organizationId, input);
        const stack = await dataAccess.client.stack.create({
            data: {
                organizationId,
                projectId: input.projectId,
                environmentId: input.environmentId,
                name: input.githubRepositoryName,
                configurationMode: "FILE",
                sourceType: "GITHUB",
                githubAppInstallationId: input.githubAppInstallationId,
                githubRepositoryId: input.githubRepositoryId,
                githubRepositoryOwner: input.githubRepositoryOwner,
                githubRepositoryName: input.githubRepositoryName,
                gitBranch: input.gitBranch,
                sourcePath: sourcePath.data,
                autoDeploy: input.autoDeploy ?? true,
            },
        });
        this.invalidate(stack);
        return stack;
    }

    async forEnvironment(organizationId: string, environmentId: string) {
        return dataAccess.client.stack.findFirst({
            where: { organizationId, environmentId, configurationMode: "FILE" },
        });
    }

    async planFromGitHub(
        organizationId: string,
        stackId: string,
        ref?: string,
        images?: ImageChoice,
    ): Promise<FilePlan> {
        const stack = await this.getStack(organizationId, stackId);
        const branch = ref ?? (stack.gitBranch as string);
        const path = stack.sourcePath ?? DEFAULT_FILE_PATH;
        const file = await githubAppService
            .readRepositoryFile(organizationId, this.selection(stack), branch, path)
            .catch((error: unknown) => {
                if (!(error instanceof GitHubRequestError) || error.status !== 404) throw error;
                throw new ServiceException(
                    `${stack.githubRepositoryOwner}/${stack.githubRepositoryName} has no ${path} on ${branch}. Add one, or choose another repository.`,
                );
            });
        return this.plan(organizationId, stackId, file.content, file.commitSha, images);
    }

    /** Stored with the Environment's revision, so applying it later does exactly what was reviewed. */
    async plan(
        organizationId: string,
        stackId: string,
        text: string,
        commitSha: string | null,
        images?: ImageChoice,
    ): Promise<FilePlan> {
        const stack = await this.getStack(organizationId, stackId);
        const computed = await this.compute(stack, text, images, commitSha);
        const draft = await dataAccess.client.stackDraft.create({
            data: {
                stackId,
                status: computed.status,
                encryptedSourceYaml: CryptoUtils.encrypt(text),
                encryptedEnvFile: CryptoUtils.encrypt(""),
                encryptedSpec: CryptoUtils.encrypt(JSON.stringify(computed.desired)),
                issuesJson: computed.issues,
                sourceCommitSha: commitSha,
                sourceContentHash: createHash("sha256").update(text).digest("hex"),
                planJson: computed.plan as unknown as Prisma.InputJsonValue,
                environmentRevision: computed.revision,
            },
        });
        this.invalidate(stack);
        return this.toPlan(stack, draft);
    }

    async preview(organizationId: string, stackId: string, text: string, images?: ImageChoice) {
        const stack = await this.getStack(organizationId, stackId);
        const computed = await this.compute(stack, text, images);
        return { status: computed.status, issues: computed.issues, ...computed.plan };
    }

    private async compute(stack: FileStack, text: string, images: ImageChoice = {}, commitSha?: string | null) {
        const parsed = parseFastployFile(text);
        const empty = { services: [], missingSecrets: [], secretSource: this.secretSource(stack) };
        if (!parsed.file) return { status: "INVALID" as const, issues: parsed.issues, desired: [], plan: empty };
        const [storages, registries] = await Promise.all([
            objectStorageConnectionService.getAll(stack.organizationId),
            dataAccess.client.containerRegistryConnection.findMany({
                where: { organizationId: stack.organizationId },
                select: { id: true, name: true, registryHost: true },
            }),
        ]);
        const fastployBackups = storages.find(({ managed }) => managed);
        let desired: DesiredService[];
        try {
            desired = desiredServices(servicesForEnvironment(parsed.file, stack.environment), {
                github: this.selectionWithBranch(stack),
                vaultLinked: !!stack.environment.zeeliVaultLink,
                registries,
                backups: {
                    defaultStorage: fastployBackups?.name,
                    byDefault: stack.environment.type === "PRODUCTION" && !!fastployBackups,
                },
            });
        } catch (error) {
            if (!(error instanceof FileServiceError)) throw error;
            return {
                status: "INVALID" as const,
                issues: [{ message: error.message, path: `services.${error.service}` }],
                desired: [],
                plan: empty,
            };
        }
        const storageIssue = backupStorageIssue(desired, storages);
        if (storageIssue) return { status: "INVALID" as const, issues: [storageIssue], desired: [], plan: empty };
        const current = await fileStateService.current(
            stack.environmentId,
            stack.id,
            desired.map(({ name }) => name),
        );
        desired = withDeployedImages(desired, current, chosenImages(desired, images));
        const orphans = [...current.values()].filter(
            ({ name, stack: owner }) => owner?.id === stack.id && !desired.some((service) => service.name === name),
        );
        const [checks, dns, taken] = await Promise.all([
            this.checkImages(stack.organizationId, stack.environmentId, desired),
            this.dnsWarnings(stack, desired, current),
            this.takenPublicPorts(stack.environmentId, desired, current),
        ]);
        const services = [
            ...desired.map((service) => {
                const existing = current.get(service.name);
                const plan = withImageCheck(
                    withPublicPorts(planService(service, existing, stack.id), service, taken),
                    service,
                    existing,
                    checks.get(service.name),
                );
                const waiting = dns.get(service.name);
                return waiting ? { ...plan, warning: [plan.warning, waiting].filter(Boolean).join(" ") } : plan;
            }),
            ...orphans.map(planOrphan),
        ];
        const missingSecrets = await fileStateService.missingSecrets(
            stack.organizationId,
            stack.environmentId,
            desired,
            current,
            !!stack.environment.zeeliVaultLink,
        );
        return {
            status: "READY" as const,
            issues: [],
            desired,
            revision: fileStateService.revision(current),
            plan: {
                services: await this.withRunningCommits(stack, services, current, commitSha),
                missingSecrets,
                secretSource: this.secretSource(stack),
            },
        };
    }

    /** Except those of services whose `expose` the file sets, which apply rewrites. */
    private async takenPublicPorts(
        environmentId: string,
        desired: DesiredService[],
        current: Map<string, CurrentService>,
    ): Promise<TakenPorts> {
        const taken: TakenPorts = new Map();
        if (!desired.some(({ exposures }) => exposures?.length)) return taken;
        const rewritten = desired.flatMap(({ name, exposures }) => {
            const appId = exposures && current.get(name)?.appId;
            return appId ? [appId] : [];
        });
        const { computeId } = await dataAccess.client.environment.findUniqueOrThrow({
            where: { id: environmentId },
            select: { computeId: true },
        });
        const held = await dataAccess.client.appPublicPort.findMany({
            where: { computeId, appId: { notIn: rewritten } },
            select: { appId: true, publicPort: true, protocol: true },
        });
        for (const { publicPort, ...exposure } of held)
            taken.set(publicPort, [...(taken.get(publicPort) ?? []), exposure]);
        return taken;
    }

    /** A service whose only changes apply live counts as unchanged here: they apply without a build or rollout. */
    private async withRunningCommits(
        stack: FileStack,
        services: ServicePlan[],
        current: Map<string, CurrentService>,
        commitSha?: string | null,
    ): Promise<ServicePlan[]> {
        const built = services.flatMap(({ service, action, live }) => {
            const app = current.get(service);
            const kept = action === "unchanged" || (action === "update" && live);
            return kept && app?.settings.sourceType === "GITHUB" ? [app] : [];
        });
        if (!commitSha || !built.length) return services;
        const appIds = built.map(({ appId }) => appId);
        const [latest, pending] = await Promise.all([
            newestDeployments(appIds),
            projectDeploymentService.getPending(stack.organizationId, stack.environmentId, appIds),
        ]);
        const kept = async (app: CurrentService) => {
            const changed = pending.some(({ appId }) => appId === app.appId);
            const commit = runningCommit(latest.get(app.appId), changed, commitSha);
            if (!commit) return undefined;
            const folders = buildInputFolders(app.settings);
            const same = await githubAppService.sameFolders(
                stack.organizationId,
                this.selection(stack),
                [commit, commitSha],
                folders,
            );
            return same ? { commit, folders } : undefined;
        };
        const runs = new Map(await Promise.all(built.map(async (app) => [app.name, await kept(app)] as const)));
        return services.map((plan) => {
            const running = runs.get(plan.service);
            return running ? { ...plan, runs: running } : plan;
        });
    }

    /** So a plan says before anything changes when a Server could not pull one. */
    private async checkImages(organizationId: string, environmentId: string, desired: DesiredService[]) {
        const images = desired.filter(({ settings }) => settings.containerImageSource);
        // A registry the control plane cannot reach is checked from the Environment's Compute, where the image runs.
        const { computeId } = await dataAccess.client.environment.findUniqueOrThrow({
            where: { id: environmentId },
            select: { computeId: true },
        });
        const checks = await Promise.all(
            images.map(({ settings }) =>
                imagePullService.check(
                    organizationId,
                    {
                        containerImageSource: settings.containerImageSource ?? null,
                        containerRegistryConnectionId: settings.containerRegistryConnectionId ?? null,
                        containerRegistryUsername: null,
                        containerRegistryPassword: null,
                    },
                    undefined,
                    { computeId },
                ),
            ),
        );
        return new Map(images.map(({ name }, index) => [name, checks[index]]));
    }

    /** Domains Fastploy writes in Cloudflare are left out, since it adds theirs. */
    private async dnsWarnings(stack: FileStack, desired: DesiredService[], current: Map<string, CurrentService>) {
        const added = desired.flatMap(({ name, domains = [] }) =>
            domains
                .filter(
                    ({ hostname }) => !current.get(name)?.domains.some((appDomain) => appDomain.hostname === hostname),
                )
                .map(({ hostname }) => ({ name, hostname })),
        );
        const warnings = new Map<string, string>();
        if (!added.length) return warnings;
        const { computeId } = await dataAccess.client.environment.findUniqueOrThrow({
            where: { id: stack.environmentId },
            select: { computeId: true },
        });
        // Without a public address yet, every hostname would look wrong; the Compute's own status says so.
        const addresses = await entranceAddresses(computeId).catch((): string[] => []);
        if (!addresses.length) return warnings;
        const unreached = await mapConcurrent(added, 8, async ({ name, hostname }) => {
            const domain = await domainService.findCovering(stack.organizationId, hostname);
            if (domain?.cloudflareZoneId) return undefined;
            const dns = await resolveDnsTarget(hostname, addresses).catch(() => undefined);
            return !dns || reachesCompute(dns.state) ? undefined : { name, hostname };
        });
        for (const { name, hostname } of unreached.filter((item) => item !== undefined)) {
            const said = `DNS does not send ${hostname} to this Compute yet; it goes live once you add its record, which fastploy status names after deploying.`;
            warnings.set(name, [warnings.get(name), said].filter(Boolean).join(" "));
        }
        return warnings;
    }

    /**
     * With secrets missing it saves the changes and waits, so a person can set them. A commit that deploys nothing
     * still gets a Stack Deployment, so it reads as live. An `idempotencyKey` returns a deployment already started, so
     * a client that lost the answer can send it twice.
     */
    async apply(
        organizationId: string,
        planId: string,
        options: { deleteOrphans?: string[]; trigger?: string; idempotencyKey?: string } = {},
    ): Promise<ApplyResult> {
        const draft = await dataAccess.client.stackDraft.findFirst({
            where: { id: planId, stack: { organizationId, configurationMode: "FILE" } },
        });
        if (!draft) throw new ServiceException("Plan not found.");
        const started = await this.startedWith(draft.stackId, options.idempotencyKey);
        if (started) return started;
        const applied = await this.applyDraft(organizationId, draft, options);
        await this.planAgain(organizationId, draft);
        return applied;
    }

    /** When that fails, the applied plan stays the latest. */
    private async planAgain(organizationId: string, draft: StackDraft) {
        const text = CryptoUtils.decrypt(draft.encryptedSourceYaml);
        await this.plan(organizationId, draft.stackId, text, draft.sourceCommitSha).catch((error: unknown) => {
            console.warn(`[FileStack] Stack ${draft.stackId} was not planned again after its apply.`, error);
        });
    }

    private async applyDraft(
        organizationId: string,
        draft: StackDraft,
        options: { deleteOrphans?: string[]; trigger?: string; idempotencyKey?: string },
    ): Promise<ApplyResult> {
        const { idempotencyKey } = options;
        const stack = await this.getStack(organizationId, draft.stackId);
        const plan = this.toPlan(stack, draft);
        assertApplicable(plan);
        const desired = JSON.parse(CryptoUtils.decrypt(draft.encryptedSpec)) as DesiredService[];
        const current = await fileStateService.current(
            stack.environmentId,
            stack.id,
            desired.map(({ name }) => name),
        );
        if (fileStateService.revision(current) !== draft.environmentRevision)
            throw new ConflictException("The Environment changed since this plan. Plan again, review it, then apply.");
        await stackService.releasableStack(organizationId, stack.id);
        const changed = new Set(
            plan.services
                .filter(({ action }) => action === "create" || action === "update")
                .map(({ service }) => service),
        );
        const applied = await fileApplyService.apply(stack, desired, current, changed, options.deleteOrphans);
        this.invalidate(stack);
        const outdated = await this.outdated(stack, desired, applied.appIds, draft.sourceCommitSha, plan.services);
        const live = new Set(plan.services.filter((service) => service.live).map(({ service }) => service));
        const deploy = desired.filter(
            ({ name }) => (changed.has(name) && !live.has(name)) || !current.has(name) || outdated.has(name),
        );
        const deploying = new Set(deploy);
        await this.applyLiveChanges(
            desired.filter((service) => !deploying.has(service)),
            live,
            applied.appIds,
        );
        if (plan.missingSecrets.length) return { waitingForSecrets: true, changed: [...changed] };
        if (!deploy.length && (await this.deployed(stack.id, draft.sourceCommitSha)))
            return { waitingForSecrets: false, changed: [...applied.changed] };
        const deployment = await stackService.deployRelease(stack, draft, options.trigger ?? "MANUAL", async (tx) => ({
            spec: this.releaseSpec(stack, desired),
            members: await this.members(
                tx,
                stack.id,
                deploy.map(({ name }) => name),
            ),
            sourceCommitSha: draft.sourceCommitSha,
            idempotencyKey,
        }));
        return { stackDeploymentId: deployment.id, waitingForSecrets: false, changed: [...applied.changed] };
    }

    private async startedWith(stackId: string, idempotencyKey?: string): Promise<ApplyResult | undefined> {
        if (!idempotencyKey) return undefined;
        const started = await dataAccess.client.stackDeployment.findUnique({
            where: { stackId_idempotencyKey: { stackId, idempotencyKey } },
            select: { id: true },
        });
        return started ? { stackDeploymentId: started.id, waitingForSecrets: false, changed: [] } : undefined;
    }

    /**
     * A deployment would restart them for nothing. Creating extensions again is harmless, and repairs a first
     * deployment whose setup failed.
     */
    private async applyLiveChanges(kept: DesiredService[], live: Set<string>, appIds: Map<string, string>) {
        await mapConcurrent(kept, 4, async (service) => {
            const appId = appIds.get(service.name) as string;
            if (service.appType === "APP") {
                if (live.has(service.name)) await appService.applyAccess(appId);
            } else if (live.has(service.name) || needsSetup(service)) {
                await fileApplyService.prepareDatabase(appId, service.extensions ?? []);
            }
        });
    }

    /**
     * Services with changes saved outside the file, such as `fastploy env set`, deploy too, since nothing else would.
     */
    private async outdated(
        stack: FileStack,
        desired: DesiredService[],
        appIds: Map<string, string>,
        commitSha: string | null,
        services: ServicePlan[],
    ) {
        const ids = [...appIds.values()];
        const [latest, pending] = await Promise.all([
            newestDeployments(ids),
            projectDeploymentService.getPending(stack.organizationId, stack.environmentId, ids),
        ]);
        const saved = new Set(pending.map(({ appId }) => appId));
        const kept = new Map(services.map(({ service, runs }) => [service, runs?.commit]));
        const behind = ({ name, settings }: DesiredService) => {
            const appId = appIds.get(name) as string;
            const deployment = latest.get(appId);
            if (deployment?.status !== "APPLIED" || saved.has(appId)) return true;
            if (settings.sourceType !== "GITHUB") return false;
            return (
                !commitSha || (deployment.gitCommitHash !== commitSha && deployment.gitCommitHash !== kept.get(name))
            );
        };
        return new Set(desired.filter(behind).map(({ name }) => name));
    }

    /** A plan that deploys nothing records one without services. */
    private async deployed(stackId: string, commitSha: string | null) {
        if (!commitSha) return true;
        const newest = await this.newestDeployment(stackId);
        return newest?.status === "DEPLOYED" && newest.release.sourceCommitSha === commitSha;
    }

    private newestDeployment(stackId: string) {
        return dataAccess.client.stackDeployment.findFirst({
            where: { stackId },
            orderBy: { createdAt: "desc" },
            select: { status: true, trigger: true, release: { select: { sourceCommitSha: true } } },
        });
    }

    /** So GitHub telling of a push again deploys nothing, while a branch reset to an earlier commit deploys it. */
    private async alreadyPushed(stack: FileStack, commitSha: string) {
        if (stack.queuedCommitSha === commitSha) return true;
        const newest = await this.newestDeployment(stack.id);
        return (
            newest?.trigger === "GITHUB" && newest.status !== "ERROR" && newest.release.sourceCommitSha === commitSha
        );
    }

    /** While another deployment runs, the push waits for it, and a newer push takes the place of an older one. */
    async onPush(organizationId: string, stackId: string, commitSha: string) {
        const stack = await this.getStack(organizationId, stackId);
        if (await this.alreadyPushed(stack, commitSha)) return undefined;
        const plan = await this.planFromGitHub(organizationId, stackId, commitSha);
        if (!deploysOnPush(stack) || !planIsSafe(plan)) return plan;
        await this.applyOrQueue(organizationId, plan.id, stack, commitSha);
        return plan;
    }

    /** Applying refuses before it changes anything, while a deployment runs or once the Environment changed. */
    async applyOrQueue(
        organizationId: string,
        planId: string,
        stack: Pick<Stack, "id" | "projectId">,
        commitSha: string,
    ) {
        try {
            return await this.apply(organizationId, planId, { trigger: "GITHUB" });
        } catch (error) {
            if (!(error instanceof ConflictException)) throw error;
            await dataAccess.client.stack.update({ where: { id: stack.id }, data: { queuedCommitSha: commitSha } });
            this.invalidate(stack);
            // Without a deployment running, or once it ended before the push was queued, nothing else would start it.
            await this.deployQueued(stack.id);
            return undefined;
        }
    }

    /** The server runs it every 10 seconds. */
    async deployQueuedPushes() {
        const queued = await dataAccess.client.stack.findMany({
            where: { queuedCommitSha: { not: null } },
            select: { id: true },
        });
        for (const { id } of queued) {
            // Applies at once could pick the same generated label: each reads the taken labels before saving.
            await this.deployQueued(id).catch((error: unknown) => {
                console.error(`[FileStack] The queued push of Stack ${id} did not deploy.`, error);
            });
        }
    }

    /**
     * The Stack gives it up first, so of two callers only one deploys it; the plan is made again, since the deployment
     * before it changed the Environment. One that must wait after all is queued again, unless a newer push is.
     */
    async deployQueued(stackId: string) {
        const queued = await dataAccess.client.stack.findUnique({
            where: { id: stackId },
            select: { organizationId: true, queuedCommitSha: true },
        });
        const commitSha = queued?.queuedCommitSha;
        if (!commitSha || (await stackService.busy(stackId))) return;
        const claimed = await dataAccess.client.stack.updateMany({
            where: { id: stackId, queuedCommitSha: commitSha },
            data: { queuedCommitSha: null },
        });
        if (claimed.count !== 1) return;
        const stack = await this.getStack(queued.organizationId, stackId);
        this.invalidate(stack);
        if (!deploysOnPush(stack)) return;
        const plan = await this.planFromGitHub(queued.organizationId, stackId, commitSha);
        if (!planIsSafe(plan)) return;
        await this.apply(queued.organizationId, plan.id, { trigger: "GITHUB" }).catch(async (error: unknown) => {
            if (!(error instanceof ConflictException)) throw error;
            await dataAccess.client.stack.updateMany({
                where: { id: stackId, queuedCommitSha: null },
                data: { queuedCommitSha: commitSha },
            });
            this.invalidate(stack);
        });
    }

    /** Without the Checks permission the check is skipped and logged. */
    async onPullRequest(organizationId: string, stackId: string, headSha: string) {
        const stack = await this.getStack(organizationId, stackId);
        const selection = this.selection(stack);
        const file = await githubAppService
            .readRepositoryFile(organizationId, selection, headSha, stack.sourcePath ?? DEFAULT_FILE_PATH)
            .catch(() => undefined);
        const preview = file
            ? await this.preview(organizationId, stackId, file.content)
            : {
                  status: "INVALID" as const,
                  issues: [
                      { message: `${stack.sourcePath ?? DEFAULT_FILE_PATH} is missing in this commit.`, path: "" },
                  ],
                  services: [],
                  missingSecrets: [],
                  secretSource: this.secretSource(stack),
              };
        const environment = await dataAccess.client.environment.findUniqueOrThrow({
            where: { id: stack.environmentId },
            select: { name: true },
        });
        await githubAppService
            .createCheckRun(organizationId, selection, {
                headSha,
                name: `Fastploy plan (${environment.name})`,
                ...planCheck(preview, environment.name, deploysOnPush(stack)),
            })
            .catch((error: unknown) => {
                if (!(error instanceof GitHubRequestError) || error.status !== 403) throw error;
                console.warn(
                    `[FileStack] No plan check on ${selection.githubRepositoryOwner}/${selection.githubRepositoryName}: the Fastploy GitHub App lacks the Checks write permission.`,
                );
            });
    }

    /** A service the plan creates exists once the plan applies: a Stack that deploys pushes applies it first. */
    async setMissingSecret(
        organizationId: string,
        stackId: string,
        input: { service: string; name: string; value: string },
    ) {
        const stack = await this.getStack(organizationId, stackId);
        if (stack.environment.zeeliVaultLink)
            throw new ServiceException(
                `${stack.environment.name} reads secrets from Zeeli Vault. Set ${input.name} there.`,
            );
        const plan = await this.latestPlan(organizationId, stackId);
        const missing = plan?.missingSecrets.find(({ service }) => service === input.service)?.names ?? [];
        if (!plan || !missing.includes(input.name))
            throw new ServiceException(`The plan does not wait for ${input.name} on ${input.service}.`);
        const appId = await this.serviceApp(stack, plan, input.service);
        await appVariablesService.setValues(appId, { [input.name]: input.value });
        // ponytail: planned again from the file alone, so images a promotion or rollback chose give way to those running.
        const draft = await dataAccess.client.stackDraft.findUniqueOrThrow({ where: { id: plan.id } });
        const next = await this.plan(
            organizationId,
            stackId,
            CryptoUtils.decrypt(draft.encryptedSourceYaml),
            draft.sourceCommitSha,
        );
        if (deploysOnPush(stack) && planIsSafe(next) && next.commitSha)
            await this.applyOrQueue(organizationId, next.id, stack, next.commitSha);
    }

    private async serviceApp(stack: FileStack, plan: FilePlan, service: string) {
        const find = () =>
            dataAccess.client.stackMember.findFirst({
                where: { stackId: stack.id, serviceName: service },
                select: { appId: true },
            });
        const member = await find();
        if (member) return member.appId;
        if (!deploysOnPush(stack))
            throw new ServiceException(
                `${service} does not exist yet. Apply the plan: it creates ${service} and waits for its secrets.`,
            );
        await this.apply(stack.organizationId, plan.id);
        const created = await find();
        if (!created) throw new ServiceException(`${service} does not exist yet.`);
        return created.appId;
    }

    async setDeployMode(organizationId: string, stackId: string, automatic: boolean) {
        const stack = await this.getStack(organizationId, stackId);
        await dataAccess.client.stack.update({ where: { id: stack.id }, data: { autoDeploy: automatic } });
        this.invalidate(stack);
    }

    /** The Apps stay, and the dashboard manages every field again. */
    async unlink(organizationId: string, stackId: string) {
        const stack = await this.getStack(organizationId, stackId);
        await dataAccess.client.stack.delete({ where: { id: stack.id } });
        this.invalidate(stack);
        await netConfigService.publishForEnvironment(stack.environmentId);
    }

    /** The file text only for people who can change the Stack. */
    async workspace(organizationId: string, stackId: string, withFile: boolean): Promise<FileStackWorkspaceModel> {
        const stack = await this.getStack(organizationId, stackId);
        const [environment, members, deployments, draft] = await Promise.all([
            dataAccess.client.environment.findUniqueOrThrow({
                where: { id: stack.environmentId },
                select: { name: true },
            }),
            dataAccess.client.stackMember.findMany({
                where: { stackId },
                include: { app: { select: memberAppSelect } },
                orderBy: { sortOrder: "asc" },
            }),
            dataAccess.client.stackDeployment.findMany({
                where: { stackId },
                orderBy: { createdAt: "desc" },
                take: 30,
                include: {
                    release: { select: { version: true } },
                    apps: {
                        include: { app: { select: { name: true } }, stackMember: { select: { serviceName: true } } },
                        orderBy: { sortOrder: "asc" },
                    },
                },
            }),
            dataAccess.client.stackDraft.findFirst({ where: { stackId }, orderBy: { createdAt: "desc" } }),
        ]);
        const overrides = await this.overrides(stack, members, draft);
        return {
            id: stack.id,
            name: stack.name,
            projectId: stack.projectId,
            environmentId: stack.environmentId,
            environmentName: environment.name,
            autoDeploy: stack.autoDeploy,
            previewsEnabled: stack.previewsEnabled,
            previewPullRequest: stack.previewPullRequest,
            desiredState: stack.desiredState,
            lifecycleStatus: stack.lifecycleStatus,
            lifecycleError: stack.lifecycleError,
            repository: {
                owner: stack.githubRepositoryOwner ?? "",
                name: stack.githubRepositoryName ?? "",
                branch: stack.gitBranch ?? "",
                path: stack.sourcePath ?? DEFAULT_FILE_PATH,
            },
            plan: draft ? this.toPlan(stack, draft) : undefined,
            fileText: withFile && draft ? CryptoUtils.decrypt(draft.encryptedSourceYaml) : undefined,
            members: members.map((member) => ({
                id: member.id,
                serviceName: member.serviceName,
                appId: member.appId,
                appName: member.app.name,
                appType: member.app.appType,
                hostname: member.app.domains[0]?.hostname ?? null,
                image: member.app.containerImageSource ?? null,
                runningCommit: member.app.deployments[0]?.gitCommitHash ?? null,
                volumes: member.app.appVolumes.map(({ id, containerMountPath, stackVolumeName, size }) => ({
                    id,
                    name: stackVolumeName || containerMountPath,
                    size,
                })),
                managedFields: JSON.parse(member.managedFields) as string[],
                overriddenFields: JSON.parse(member.overriddenFields) as string[],
                overrides: overrides.get(member.serviceName),
            })),
            deployments: deployments.map((deployment) => ({
                id: deployment.id,
                status: deployment.status,
                trigger: deployment.trigger,
                releaseVersion: deployment.release.version,
                errorMessage: deployment.errorMessage,
                createdAt: deployment.createdAt,
                apps: deployment.apps.map((item) => ({
                    id: item.id,
                    appId: item.appId,
                    appName: item.app.name,
                    serviceName: item.stackMember.serviceName,
                    deploymentId: item.deploymentId,
                    status: item.status,
                    errorMessage: item.errorMessage,
                })),
            })),
        };
    }

    private async overrides(
        stack: FileStack,
        members: { serviceName: string; overriddenFields: string }[],
        draft: StackDraft | null,
    ) {
        const drifted = members
            .map(({ serviceName, overriddenFields }) => ({
                serviceName,
                fields: JSON.parse(overriddenFields) as string[],
            }))
            .filter(({ fields }) => fields.length);
        if (!drifted.length || !draft) return new Map<string, FileOverride[]>();
        const current = await fileStateService.current(
            stack.environmentId,
            stack.id,
            drifted.map(({ serviceName }) => serviceName),
        );
        const file = parseFastployFile(CryptoUtils.decrypt(draft.encryptedSourceYaml)).file;
        const inFile = file ? servicesForEnvironment(file, stack.environment) : {};
        return new Map(
            drifted.map(({ serviceName, fields }) => {
                const app = current.get(serviceName);
                const exported = app && exportService(app);
                const dashboard = exported && "service" in exported ? exported.service : undefined;
                return [serviceName, overrideValues(fields, dashboard, inFile[serviceName])] as const;
            }),
        );
    }

    async summary(organizationId: string, stackId: string): Promise<FileStackSummary> {
        const [stack, members, latest, alerts] = await Promise.all([
            this.getStack(organizationId, stackId),
            dataAccess.client.stackMember.findMany({
                where: { stackId },
                orderBy: { sortOrder: "asc" },
                select: { serviceName: true, appId: true, app: { select: appSelect } },
            }),
            dataAccess.client.stackDeployment.findFirst({
                where: { stackId },
                orderBy: { createdAt: "desc" },
                select: { id: true },
            }),
            dataAccess.client.alert.findMany({
                where: { organizationId, resolvedAt: null, app: { stackMemberships: { some: { stackId } } } },
                orderBy: { openedAt: "asc" },
                select: { appId: true, kind: true, detail: true, openedAt: true },
            }),
        ]);
        const exposures = await exposedApps(members.map(({ app }) => app));
        return {
            id: stack.id,
            projectId: stack.projectId,
            environmentId: stack.environmentId,
            environment: { name: stack.environment.name, slug: stack.environment.slug, type: stack.environment.type },
            repository: {
                owner: stack.githubRepositoryOwner ?? "",
                name: stack.githubRepositoryName ?? "",
                branch: stack.gitBranch ?? "",
                path: stack.sourcePath ?? DEFAULT_FILE_PATH,
            },
            autoDeploy: stack.autoDeploy,
            queuedCommitSha: stack.queuedCommitSha,
            previews: stack.previewsEnabled,
            services: members.map(({ serviceName, appId, app }) => ({
                name: serviceName,
                appId,
                appType: app.appType,
                urls: appUrls(app, exposures),
                addresses: appAddresses(app, exposures),
                alerts: alerts.filter((alert) => alert.appId === appId).map(({ appId: _, ...alert }) => alert),
            })),
            latestDeployment: latest ? await this.deploymentStatus(organizationId, latest.id) : null,
        };
    }

    async deploymentStatus(organizationId: string, stackDeploymentId: string): Promise<StackDeploymentStatus> {
        const deployment = await dataAccess.client.stackDeployment.findFirst({
            where: { id: stackDeploymentId, stack: { organizationId } },
            include: {
                release: { select: { sourceCommitSha: true } },
                apps: {
                    orderBy: { sortOrder: "asc" },
                    include: {
                        stackMember: { select: { serviceName: true } },
                        app: { select: appSelect },
                    },
                },
            },
        });
        if (!deployment) throw new ServiceException("Deployment not found.");
        const recorded = await dataAccess.client.appDeployment.findMany({
            where: { id: { in: deployment.apps.map(({ deploymentId }) => deploymentId) } },
            select: { id: true, image: true, failedStage: true },
        });
        const records = new Map(recorded.map((record) => [record.id, record]));
        const commitSha = deployment.release.sourceCommitSha;
        const exposures = await exposedApps(deployment.apps.map(({ app }) => app));
        return {
            id: deployment.id,
            stackId: deployment.stackId,
            status: deployment.status,
            trigger: deployment.trigger,
            commitSha,
            errorMessage: deployment.errorMessage,
            createdAt: deployment.createdAt,
            finishedAt: deployment.finishedAt,
            services: deployment.apps.map((item) => ({
                name: item.stackMember.serviceName,
                appId: item.appId,
                deploymentId: item.deploymentId,
                status: item.status,
                errorMessage: item.errorMessage,
                failedStage:
                    item.status === "ERROR" ? deploymentStage(records.get(item.deploymentId)?.failedStage) : null,
                image: records.get(item.deploymentId)?.image ?? null,
                urls: appUrls(item.app, exposures),
                addresses: appAddresses(item.app, exposures),
            })),
            replacedBy: deployment.status === "DEPLOYED" ? await this.replacement(deployment, commitSha) : null,
        };
    }

    private async replacement(deployment: { stackId: string; createdAt: Date }, commitSha: string | null) {
        const later = await dataAccess.client.stackDeployment.findFirst({
            where: {
                stackId: deployment.stackId,
                status: "DEPLOYED",
                createdAt: { gt: deployment.createdAt },
                release: { sourceCommitSha: { not: commitSha } },
            },
            orderBy: { createdAt: "desc" },
            select: { id: true, finishedAt: true, release: { select: { sourceCommitSha: true } } },
        });
        return later && { id: later.id, commitSha: later.release.sourceCommitSha, finishedAt: later.finishedAt };
    }

    async deployments(
        organizationId: string,
        stackId: string,
        filter: { commit?: string; idempotencyKey?: string; limit?: number } = {},
    ): Promise<StackDeploymentStatus[]> {
        const { commit, idempotencyKey, limit = 10 } = filter;
        const deployments = await dataAccess.client.stackDeployment.findMany({
            where: {
                stackId,
                stack: { organizationId },
                ...(commit && { release: { sourceCommitSha: { startsWith: commit } } }),
                ...(idempotencyKey && { idempotencyKey }),
            },
            orderBy: { createdAt: "desc" },
            take: limit,
            select: { id: true },
        });
        return Promise.all(deployments.map(({ id }) => this.deploymentStatus(organizationId, id)));
    }

    /**
     * The deployment may be another Environment's, for a promotion, as long as both follow the same repository in one
     * Project.
     */
    async releaseOf(organizationId: string, stackDeploymentId: string, targetStackId: string) {
        const [source, target] = await Promise.all([
            dataAccess.client.stackDeployment.findFirst({
                where: { id: stackDeploymentId, stack: { organizationId, configurationMode: "FILE" } },
                select: {
                    status: true,
                    finishedAt: true,
                    release: { select: { sourceCommitSha: true } },
                    stack: { select: { id: true, projectId: true, githubRepositoryId: true } },
                },
            }),
            this.getStack(organizationId, targetStackId),
        ]);
        if (!source) throw new ServiceException("Deployment not found.");
        const commitSha = source.release.sourceCommitSha;
        if (source.status !== "DEPLOYED" || !commitSha || !source.finishedAt)
            throw new ServiceException("Only a deployment of a commit that finished can be deployed again.");
        if (
            source.stack.projectId !== target.projectId ||
            source.stack.githubRepositoryId !== target.githubRepositoryId
        )
            throw new ServiceException(
                "Both Environments must be in the same Project and follow the same repository to promote between them.",
            );
        return { commitSha, images: await this.imagesAt(source.stack.id, source.finishedAt) };
    }

    private async imagesAt(stackId: string, at: Date) {
        const members = await dataAccess.client.stackMember.findMany({
            where: { stackId },
            select: { serviceName: true, appId: true },
        });
        const images = await Promise.all(
            members.map(async ({ serviceName, appId }) => {
                const ran = await dataAccess.client.appDeployment.findFirst({
                    where: { appId, status: "APPLIED", image: { not: null }, createdAt: { lte: at } },
                    orderBy: { sequence: "desc" },
                    select: { image: true, imageDigest: true },
                });
                const image = ran?.image;
                if (!image) return [];
                return [[serviceName, ran.imageDigest ? `${image.split("@")[0]}@${ran.imageDigest}` : image]];
            }),
        );
        return Object.fromEntries(images.flat()) as Record<string, string>;
    }

    async latestPlan(organizationId: string, stackId: string): Promise<FilePlan | undefined> {
        const [stack, draft] = await Promise.all([
            this.getStack(organizationId, stackId),
            dataAccess.client.stackDraft.findFirst({ where: { stackId }, orderBy: { createdAt: "desc" } }),
        ]);
        return draft ? this.toPlan(stack, draft) : undefined;
    }

    async getPlan(organizationId: string, planId: string): Promise<FilePlan> {
        const draft = await dataAccess.client.stackDraft.findFirst({
            where: { id: planId, stack: { organizationId, configurationMode: "FILE" } },
        });
        if (!draft) throw new ServiceException("Plan not found.");
        return this.toPlan(await this.getStack(organizationId, draft.stackId), draft);
    }

    async getStack(organizationId: string, stackId: string): Promise<FileStack> {
        const stack = await dataAccess.client.stack.findFirst({
            where: { id: stackId, organizationId, configurationMode: "FILE" },
            include: {
                environment: {
                    select: { name: true, slug: true, type: true, zeeliVaultLink: { select: { environmentId: true } } },
                },
            },
        });
        if (!stack) throw new ServiceException("This Environment does not follow a fastploy.yaml.");
        return stack;
    }

    private toPlan(stack: FileStack, draft: StackDraft): FilePlan {
        const stored = (draft.planJson ?? {}) as Partial<FilePlan>;
        return filePlanZodModel.parse({
            id: draft.id,
            stackId: stack.id,
            environmentId: stack.environmentId,
            commitSha: draft.sourceCommitSha,
            status: draft.status === "READY" ? "READY" : "INVALID",
            issues: draft.issuesJson,
            services: stored.services ?? [],
            missingSecrets: stored.missingSecrets ?? [],
            secretSource: stored.secretSource ?? this.secretSource(stack),
            createdAt: draft.createdAt,
        });
    }

    private releaseSpec(stack: FileStack, desired: DesiredService[]): StackSpec {
        return {
            name: stack.name,
            namedVolumes: [],
            services: desired.map((service) => ({
                name: service.name,
                ...(service.settings.sourceType === "GITHUB"
                    ? { build: { context: ".", dockerfile: "Dockerfile" } }
                    : {}),
                ...(service.extensions ? { extensions: service.extensions } : {}),
                command: [],
                environment: {},
                environmentSources: {},
                dependsOn: service.dependsOn,
                ports: (service.ports ?? []).map(({ port, protocol }) => ({ target: port, protocol })),
                volumes: [],
                replicas: service.settings.replicas ?? 1,
            })),
        };
    }

    private members(tx: Prisma.TransactionClient, stackId: string, names: string[]) {
        return tx.stackMember.findMany({ where: { stackId, serviceName: { in: names } } });
    }

    selection(stack: Stack): GitHubRepositorySelection {
        const { githubAppInstallationId, githubRepositoryId, githubRepositoryOwner, githubRepositoryName } = stack;
        if (!githubAppInstallationId || !githubRepositoryId || !githubRepositoryOwner || !githubRepositoryName)
            throw new ServiceException("Link a GitHub repository to this Environment.");
        return { githubAppInstallationId, githubRepositoryId, githubRepositoryOwner, githubRepositoryName };
    }

    private selectionWithBranch(stack: Stack) {
        return stack.gitBranch ? { ...this.selection(stack), gitBranch: stack.gitBranch } : null;
    }

    private secretSource(stack: FileStack): "vault" | "fastploy" {
        return stack.environment.zeeliVaultLink ? "vault" : "fastploy";
    }

    private invalidate(stack: Pick<Stack, "id" | "projectId">) {
        liveChanges.publish({ topic: "stack", id: stack.id, projectId: stack.projectId });
    }
}

function assertApplicable(plan: FilePlan) {
    if (plan.status === "INVALID") throw new ServiceException("Fix fastploy.yaml before applying it.");
    const blocked = plan.services.filter(({ action }) => action === "blocked");
    if (blocked.length)
        throw new ServiceException(blocked.map(({ service, reason }) => `${service}: ${reason}`).join(" "));
}

function deploysOnPush(stack: Pick<Stack, "autoDeploy" | "desiredState">) {
    return stack.autoDeploy && stack.desiredState === "RUNNING";
}

function needsSetup({ extensions, settings, publicAccess }: DesiredService) {
    return !!extensions?.length || settings.connectionPooling === true || publicAccess === true;
}

const fileStackService = new FileStackService();
export default fileStackService;

function backupStorageIssue(desired: DesiredService[], storages: { name: string }[]) {
    const names = storages.map(({ name }) => name);
    for (const { name, backup } of desired) {
        const wanted = backup ? backup.storage : undefined;
        if (!wanted || names.includes(wanted)) continue;
        return {
            message: `No Storage Connection is named ${wanted}. Choose one of: ${names.join(", ") || "none yet"}.`,
            path: `services.${name}.backup.storage`,
        };
    }
    return undefined;
}

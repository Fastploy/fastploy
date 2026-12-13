import { Prisma } from "@prisma/client";
import {
    type AgentBuildRun,
    type AgentBuildSecrets,
    buildRunResultZodModel,
    buildRunZodModel,
    buildSecretsZodModel,
} from "@/shared/agent-protocol/v1/builds";
import { buildSettingsZodModel } from "@/shared/model/build-settings.model";
import { ServiceException } from "@/shared/model/service.exception.model";
import dataAccess from "../adapters/db.client";
import appGitSshKeyService from "../apps/app-git-ssh-key.service";
import { AgeSealUtils } from "../compute/age-seal.utils";
import computeRegistryService from "../compute/compute-registry.service";
import computeSettingService from "../compute/compute-setting.service";
import { signalNodeWork } from "../compute/node-work-signal.utils";
import { type GitSource, withGitSourceCredentials } from "../connections/git-source-credentials";
import { ParamService } from "../platform/param.service";
import { buildSignal } from "../signals/build.signal";
import { CryptoUtils } from "../utils/crypto.utils";
import { eachApart } from "../utils/pass.utils";
import { basicToken, buildCredentials } from "../utils/registry-credentials.utils";
import { BUILD_CAPABILITY, type BuildQueueServer, buildResources, buildServerFor } from "./build-queue.utils";
import { BUILD_GIT_IMAGE, BUILD_TIMEOUT_MINUTES, BUILDKIT_IMAGE } from "./build-workspace.constants";
import registryService from "./registry.service";

type Transaction = Prisma.TransactionClient;

/** How many times a build is handed to a Server before an Agent that stops or never takes it fails it. */
const BUILD_ATTEMPTS = 3;
/** A build's Server must start it within this long of taking it (its item's deadline). */
const START_WITHIN_MS = 15 * 60_000;
/** A cancellation waits this long for the Server to take it. */
const CANCEL_WITHIN_MS = 60 * 60_000;
/** The build's registry credential outlasts its timeout by this much, for clocks that drift apart. */
const CREDENTIAL_MARGIN_MS = 15 * 60_000;
const TIMEOUT_MS = BUILD_TIMEOUT_MINUTES * 60_000;
const MIN_RUN_SECONDS = 60;

/** The Agent's error for an item it was running when it stopped. */
const INTERRUPTED = "The Agent stopped while it ran this item, so it did not run it again.";
/** The control plane's error for an item no Agent took. */
const NOT_TAKEN = "The Server's Agent did not take this before its deadline.";

const ON_A_SERVER = ["ASSIGNED", "RUNNING"];
const ENDED = ["SUCCEEDED", "FAILED", "CANCELLED"];

/** Kept encrypted on its Deployment. */
type QueuedPlan = {
    organizationId: string;
    git: { url: string; branch: string | null; commit: string };
    source: GitSource;
    prepare: string | null;
    script: string;
    variables: Record<string, string>;
};
/** `credentials` are what its latest attempt was handed, which its log must never show. */
type BuildPlan = QueuedPlan & { credentials?: string[] };

const readPlan = (encrypted: string) => JSON.parse(CryptoUtils.decrypt(encrypted)) as BuildPlan;

type BuildEnd = { state: string; error: string | null; data: unknown };

const queuedRow = {
    id: true,
    appId: true,
    buildJobName: true,
    buildFingerprint: true,
    buildPlan: true,
    buildQueuedAt: true,
    buildAttempts: true,
    app: { select: { id: true, environmentId: true, sourceType: true } },
} satisfies Prisma.AppDeploymentSelect;
type QueuedRow = Prisma.AppDeploymentGetPayload<{ select: typeof queuedRow }>;

/**
 * Builds leave the queue oldest first and never while the Compute's registry collects garbage. A build whose Agent
 * stopped, or never took it, goes back to the queue, up to BUILD_ATTEMPTS times.
 */
class BuildQueueService {
    async enqueue(
        deploymentId: string,
        computeId: string,
        build: { name: string; method: string; fingerprint: string; plan: QueuedPlan },
    ) {
        const now = new Date();
        await dataAccess.client.appDeployment.update({
            where: { id: deploymentId },
            data: {
                // Named before the next Deployment of the same image looks, so that one waits for this build.
                buildJobName: build.name,
                buildFingerprint: build.fingerprint,
                buildWaitsForId: null,
                imageReusedAt: null,
                buildState: "QUEUED",
                buildMethod: build.method,
                buildQueuedAt: now,
                buildAssignedAt: null,
                buildStartedAt: null,
                buildFinishedAt: null,
                buildServerId: null,
                buildAttempts: 0,
                buildCancelRequestedAt: null,
                buildPlan: CryptoUtils.encrypt(JSON.stringify(build.plan)),
                buildPayload: Prisma.DbNull,
                buildDigest: null,
                buildError: null,
                buildLogAt: null,
                buildLogDoneAt: null,
                buildHandledAt: null,
            },
        });
        await this.assign(computeId);
    }

    async assign(computeId: string) {
        const forgotten = await this.forgetLostAttempts(computeId);
        if (!forgotten) return;
        for (;;) {
            const serverId = await this.assignNext(computeId, forgotten);
            if (serverId === undefined) return;
            // An empty ID is a build that failed to start: the next one may.
            if (serverId) signalNodeWork(serverId);
        }
    }

    /** A build that ended stays as it ended. */
    async cancel(deploymentId: string) {
        const now = new Date();
        const queued = await dataAccess.client.appDeployment.updateMany({
            where: { id: deploymentId, buildState: "QUEUED" },
            data: {
                buildState: "CANCELLED",
                buildFinishedAt: now,
                buildPlan: null,
                buildError: "The build was cancelled.",
            },
        });
        if (queued.count > 0) {
            await buildSignal.publish({ deploymentId });
            return;
        }
        const { count } = await dataAccess.client.appDeployment.updateMany({
            where: { id: deploymentId, buildState: { in: ON_A_SERVER }, buildCancelRequestedAt: null },
            data: { buildCancelRequestedAt: now },
        });
        if (count === 0) return;
        const row = await dataAccess.client.appDeployment.findUnique({
            where: { id: deploymentId },
            select: { buildServerId: true },
        });
        if (row?.buildServerId) signalNodeWork(row.buildServerId);
    }

    async cancelAllForApp(appId: string) {
        const builds = await dataAccess.client.appDeployment.findMany({
            where: { appId, buildState: { in: ["QUEUED", ...ON_A_SERVER] } },
            select: { id: true },
        });
        for (const { id } of builds) await this.cancel(id);
    }

    async workFor(serverId: string, now: Date) {
        const builds = await dataAccess.client.appDeployment.findMany({
            where: { buildServerId: serverId, buildState: { in: ON_A_SERVER } },
            orderBy: { buildAssignedAt: "asc" },
            select: {
                id: true,
                buildJobName: true,
                buildAttempts: true,
                buildPayload: true,
                buildAssignedAt: true,
                buildCancelRequestedAt: true,
            },
        });
        return {
            runs: builds
                .filter(({ buildPayload }) => buildPayload !== null)
                .map((build) => ({
                    source: `${build.id}:${build.buildAttempts}`,
                    payload: build.buildPayload as AgentBuildRun,
                    deadline: new Date((build.buildAssignedAt ?? now).getTime() + START_WITHIN_MS),
                })),
            cancels: builds
                .filter(({ buildCancelRequestedAt }) => buildCancelRequestedAt)
                .map((build) => ({
                    source: `${build.id}:${build.buildAttempts}`,
                    payload: { id: build.buildJobName ?? "" },
                    deadline: new Date((build.buildCancelRequestedAt ?? now).getTime() + CANCEL_WITHIN_MS),
                })),
        };
    }

    async recordStarted(source: string, serverId: string) {
        const { deploymentId, attempt } = parseSource(source);
        const { count } = await dataAccess.client.appDeployment.updateMany({
            where: { id: deploymentId, buildServerId: serverId, buildAttempts: attempt, buildState: "ASSIGNED" },
            data: { buildState: "RUNNING", buildStartedAt: new Date() },
        });
        if (count > 0) await buildSignal.publish({ deploymentId });
    }

    /**
     * A build whose Agent stopped, or never took it, goes back to the queue while it has attempts left. A result for an
     * attempt the build left is ignored.
     */
    async recordEnd(source: string, serverId: string, end: BuildEnd) {
        const { deploymentId, attempt } = parseSource(source);
        const row = await dataAccess.client.appDeployment.findFirst({
            where: {
                id: deploymentId,
                buildServerId: serverId,
                buildAttempts: attempt,
                buildState: { in: ON_A_SERVER },
            },
            select: { buildCancelRequestedAt: true, app: { select: { environment: { select: { computeId: true } } } } },
        });
        if (!row) return;
        const cancelRequested = !!row.buildCancelRequestedAt;
        if (isLost(end) && !cancelRequested && attempt < BUILD_ATTEMPTS) {
            await this.requeue({ id: deploymentId, buildAttempts: attempt });
            await this.assign(row.app.environment.computeId);
            return;
        }
        const { count } = await dataAccess.client.appDeployment.updateMany({
            where: { id: deploymentId, buildAttempts: attempt, buildState: { in: ON_A_SERVER } },
            data: {
                ...endedAs(end, cancelRequested),
                buildFinishedAt: new Date(),
                // The plan stays until the worker copied the log, which it masks with the plan's values.
                buildPayload: Prisma.DbNull,
            },
        });
        if (count === 0) return;
        await buildSignal.publish({ deploymentId });
        await this.assign(row.app.environment.computeId);
    }

    /** Builds whose Server was removed go back to the queue, and builds that waited past the build limit fail. */
    async sweep(now = new Date()) {
        const orphans = await dataAccess.client.appDeployment.findMany({
            where: { buildState: { in: ON_A_SERVER }, buildServerId: null },
            select: { id: true, buildAttempts: true },
        });
        await eachApart(
            orphans,
            1,
            ({ id }) => `[Builds] The build of Deployment ${id} did not go back to the queue.`,
            (orphan) => this.requeue(orphan),
        );
        const expired = await dataAccess.client.appDeployment.updateManyAndReturn({
            where: { buildState: "QUEUED", buildQueuedAt: { lt: new Date(now.getTime() - TIMEOUT_MS) } },
            data: {
                buildState: "FAILED",
                buildFinishedAt: now,
                buildPlan: null,
                buildError: `The build waited ${BUILD_TIMEOUT_MINUTES} minutes for a Server and never started. Check that a Server of the Compute that builds and the one that stores its images are connected and up to date (the Compute's Settings tab, Build capacity), then deploy again.`,
            },
            select: { id: true },
        });
        for (const { id } of expired) await buildSignal.publish({ deploymentId: id });
        const computes = await dataAccess.client.environment.findMany({
            where: { apps: { some: { deployments: { some: { buildState: "QUEUED" } } } } },
            select: { computeId: true },
            distinct: ["computeId"],
        });
        await eachApart(
            computes,
            1,
            ({ computeId }) => `[Builds] The queued builds of Compute ${computeId} were not assigned.`,
            ({ computeId }) => this.assign(computeId),
        );
    }

    async logged() {
        const rows = await dataAccess.client.appDeployment.findMany({
            where: {
                OR: [
                    { buildState: "RUNNING" },
                    { buildState: { in: ENDED }, buildStartedAt: { not: null }, buildLogDoneAt: null },
                ],
                buildPlan: { not: null },
                buildServerId: { not: null },
            },
            select: {
                id: true,
                buildJobName: true,
                buildState: true,
                buildServerId: true,
                buildPlan: true,
                buildLogAt: true,
                buildFinishedAt: true,
                buildServer: { select: { name: true } },
                app: { select: { environmentId: true } },
            },
        });
        return rows.flatMap(({ buildPlan, ...row }) => {
            try {
                const plan = readPlan(buildPlan ?? "");
                const secrets = [plan.source.gitToken ?? "", ...(plan.credentials ?? [])];
                return [{ ...row, values: [...Object.values(plan.variables), ...secrets] }];
            } catch (error) {
                console.error(
                    `[Builds] The log of build ${row.buildJobName} can't be masked, so it isn't copied.`,
                    error,
                );
                return [];
            }
        });
    }

    async recordLogged(deploymentId: string, at: string | null, done: boolean) {
        await dataAccess.client.appDeployment.update({
            where: { id: deploymentId },
            data: { ...(at ? { buildLogAt: at } : {}), ...(done ? { buildLogDoneAt: new Date() } : {}) },
        });
    }

    async named(deploymentId: string) {
        return dataAccess.client.appDeployment.findUnique({
            where: { id: deploymentId },
            select: { appId: true, buildJobName: true },
        });
    }

    async unhandled() {
        return dataAccess.client.appDeployment.findMany({
            where: { buildState: { in: ENDED }, buildHandledAt: null },
            orderBy: { buildFinishedAt: "asc" },
            select: {
                id: true,
                appId: true,
                buildJobName: true,
                buildState: true,
                buildError: true,
                buildFinishedAt: true,
                buildLogDoneAt: true,
                gitCommitHash: true,
            },
        });
    }

    /** False when another pass did it first. */
    async markHandled(deploymentId: string) {
        const { count } = await dataAccess.client.appDeployment.updateMany({
            where: { id: deploymentId, buildState: { in: ENDED }, buildHandledAt: null },
            data: { buildHandledAt: new Date(), buildPlan: null },
        });
        return count > 0;
    }

    /**
     * An attempt that was lost may have pushed its image, and the registry takes a build's tag once. Answers the
     * attempts it forgot, or undefined while the registry can't be reached, when no build could push either: the next
     * sweep tries again.
     */
    private async forgetLostAttempts(computeId: string) {
        const lost = await dataAccess.client.appDeployment.findMany({
            where: { buildState: "QUEUED", buildAttempts: { gt: 0 }, app: { environment: { computeId } } },
            select: { id: true, appId: true, buildJobName: true, buildAttempts: true },
        });
        try {
            for (const { appId, buildJobName } of lost)
                if (buildJobName) await registryService.forgetAttempt(computeId, appId, buildJobName);
            return new Set(lost.map(attemptOf));
        } catch (error) {
            console.warn(`[Builds] The builds of Compute ${computeId} wait for its image storage.`, error);
            return undefined;
        }
    }

    private async requeue({ id, buildAttempts }: { id: string; buildAttempts: number }) {
        await dataAccess.client.appDeployment.updateMany({
            where: { id, buildAttempts, buildState: { in: ON_A_SERVER } },
            data: {
                buildState: "QUEUED",
                buildServerId: null,
                buildAssignedAt: null,
                buildStartedAt: null,
                buildPayload: Prisma.DbNull,
            },
        });
    }

    /**
     * The Compute's row is locked for the turn, so two turns never fill one slot twice, and a garbage collection asked
     * for meanwhile waits for the build it would otherwise delete the layers of.
     */
    private async assignNext(computeId: string, forgotten: Set<string>): Promise<string | undefined> {
        const [setting, memoryLimit, memoryReservation, cpuLimit, cpuReservation] = await Promise.all(
            [
                ParamService.BUILD_SERVER,
                ParamService.BUILD_MEMORY_LIMIT,
                ParamService.BUILD_MEMORY_RESERVATION,
                ParamService.BUILD_CPU_LIMIT,
                ParamService.BUILD_CPU_RESERVATION,
            ].map((name) => computeSettingService.getString(computeId, name)),
        );
        const budget = buildSettingsZodModel.parse({ memoryLimit, memoryReservation, cpuLimit, cpuReservation });
        // Before the turn: the first build of a Compute makes its registry key, which writes the row the turn locks.
        const registryKey = await computeRegistryService.key(computeId);
        const registryServer = await computeRegistryService.server(computeId);
        return dataAccess.client.$transaction(
            async (tx) => {
                const [compute] = await tx.$queryRaw<
                    { registryHost: string | null; registryCollectRequestedAt: Date | null }[]
                >`SELECT "registryHost", "registryCollectRequestedAt" FROM "Compute" WHERE "id" = ${computeId} FOR UPDATE`;
                const registryHost = compute?.registryHost?.trim();
                if (!registryHost || compute?.registryCollectRequestedAt) return undefined;
                const [next] = await tx.$queryRaw<{ id: string }[]>`
                    SELECT d."id" FROM "AppDeployment" d
                    JOIN "App" a ON a."id" = d."appId"
                    JOIN "Environment" e ON e."id" = a."environmentId"
                    WHERE e."computeId" = ${computeId} AND d."buildState" = 'QUEUED'
                    ORDER BY d."buildQueuedAt", d."id"
                    LIMIT 1
                    FOR UPDATE OF d SKIP LOCKED`;
                if (!next) return undefined;
                const busy = await tx.appDeployment.findMany({
                    where: { buildState: { in: ON_A_SERVER }, app: { environment: { computeId } } },
                    select: { buildServerId: true },
                });
                const servers = await serversOf(tx, computeId);
                const storesImages = servers.find(({ id }) => id === registryServer?.id);
                if (!storesImages?.capabilities.includes(BUILD_CAPABILITY)) return undefined;
                const server = buildServerFor(
                    servers,
                    busy.flatMap(({ buildServerId }) => (buildServerId ? [buildServerId] : [])),
                    setting || null,
                );
                if (!server) return undefined;
                const row = await tx.appDeployment.findUniqueOrThrow({ where: { id: next.id }, select: queuedRow });
                // Lost since: whoever put it back in the queue forgets its attempt, then assigns it.
                if (row.buildAttempts > 0 && !forgotten.has(attemptOf(row))) return undefined;
                const handed = await handOut(row, server, { host: registryHost, key: registryKey }, budget).catch(
                    (error: unknown) => error as Error,
                );
                if (handed instanceof Error) {
                    // A build that cannot be handed out, such as one whose GitHub access is gone, ends here.
                    await tx.appDeployment.update({
                        where: { id: row.id },
                        data: {
                            buildState: "FAILED",
                            buildFinishedAt: new Date(),
                            buildPlan: null,
                            buildError:
                                handed instanceof ServiceException
                                    ? handed.message
                                    : `The build could not start: ${handed.message}`,
                        },
                    });
                    await buildSignal.publish({ deploymentId: row.id });
                    return "";
                }
                await tx.appDeployment.update({
                    where: { id: row.id },
                    data: {
                        buildState: "ASSIGNED",
                        buildServerId: server.id,
                        buildAssignedAt: new Date(),
                        buildAttempts: { increment: 1 },
                        buildPayload: handed.payload,
                        buildPlan: CryptoUtils.encrypt(JSON.stringify(handed.plan)),
                    },
                });
                return server.id;
            },
            { timeout: 30_000 },
        );
    }
}

/** A build whose Agent stopped while it ran, or never took it: it did not fail of itself. */
function isLost(end: BuildEnd) {
    return end.state === "FAILED" && (end.error === INTERRUPTED || end.error === NOT_TAKEN);
}

/**
 * How a build ended, from its item's final state: SUCCEEDED once its image was pushed, CANCELLED when it was stopped
 * or someone asked it to stop, FAILED otherwise, with the Agent's error.
 */
function endedAs(end: BuildEnd, cancelRequested: boolean) {
    const result = buildRunResultZodModel.safeParse(end.data);
    const data = result.success ? result.data : undefined;
    const digest = end.state === "SUCCEEDED" ? data?.digest : undefined;
    if (digest) return { buildState: "SUCCEEDED", buildDigest: digest, buildError: null };
    const cancelled = data?.cancelled || cancelRequested;
    return {
        buildState: cancelled ? "CANCELLED" : "FAILED",
        buildDigest: null,
        buildError: end.error ?? "The build failed.",
    };
}

const attemptOf = ({ id, buildAttempts }: { id: string; buildAttempts: number }) => `${id}:${buildAttempts}`;

function parseSource(source: string) {
    const [deploymentId = "", attempt = ""] = source.replace(/#\d+$/, "").split(":");
    return { deploymentId, attempt: Number(attempt) };
}

async function serversOf(tx: Transaction, computeId: string): Promise<BuildQueueServer[]> {
    const rows = await tx.computeNode.findMany({
        where: { computeId },
        select: {
            id: true,
            name: true,
            roles: true,
            status: true,
            schedulable: true,
            memoryBytes: true,
            sealingPublicKey: true,
            agentSessions: { where: { closedAt: null }, select: { capabilities: true }, take: 1 },
            replicas: {
                where: { desiredState: { not: "STOP" } },
                select: { app: { select: { memoryReservation: true, memoryLimit: true } } },
            },
        },
    });
    return rows.map(({ agentSessions: [session], replicas, memoryBytes, ...server }) => ({
        ...server,
        connected: !!session,
        capabilities: session?.capabilities ?? [],
        memoryBytes: memoryBytes === null ? null : Number(memoryBytes),
        claimedBytes: replicas.reduce(
            (sum, { app }) => sum + (app.memoryReservation ?? app.memoryLimit ?? 0) * 1_000_000,
            0,
        ),
    }));
}

/**
 * The registry credential ends shortly after the build must have; secrets are sealed to the Server's key. The timeout
 * is what the build limit leaves after the wait in the queue. The plan comes back with the credentials it handed out.
 */
async function handOut(
    row: QueuedRow,
    server: BuildQueueServer,
    registry: { host: string; key: string },
    budget: { memoryLimit: number; cpuLimit: number; cpuReservation: number },
): Promise<{ payload: AgentBuildRun; plan: BuildPlan }> {
    if (!row.buildPlan || !row.buildJobName || !row.buildFingerprint)
        throw new ServiceException("The queued build lost its plan.");
    const plan = readPlan(row.buildPlan);
    const waited = Date.now() - (row.buildQueuedAt ?? new Date()).getTime();
    const timeoutSeconds = Math.max(MIN_RUN_SECONDS, Math.floor((TIMEOUT_MS - waited) / 1000));
    const expiresAt = new Date(Date.now() + timeoutSeconds * 1000 + CREDENTIAL_MARGIN_MS);
    const source = await withGitSourceCredentials(plan.organizationId, plan.source);
    const login = buildCredentials(
        registry.key,
        {
            appId: row.app.id,
            buildName: row.buildJobName,
            attempt: row.buildAttempts + 1,
            fingerprint: row.buildFingerprint,
        },
        expiresAt,
    );
    const git = await gitCredential(row.app.id, source);
    const secrets: AgentBuildSecrets = {
        variables: Object.entries(plan.variables).map(([name, value]) => ({ name, value })),
        git,
        registry: { host: registry.host, ...login },
    };
    const sealed = AgeSealUtils.seal(
        server.sealingPublicKey ?? "",
        Buffer.from(JSON.stringify(buildSecretsZodModel.parse(secrets))),
    );
    // Checked here, so a payload the Agent would refuse fails its build instead of holding the Server's slot.
    const payload = buildRunZodModel.parse({
        id: row.buildJobName,
        app: row.app.id,
        environment: row.app.environmentId,
        git: { ...plan.git, url: source.gitUrl ?? plan.git.url },
        image: BUILDKIT_IMAGE,
        gitImage: BUILD_GIT_IMAGE,
        prepare: plan.prepare,
        script: plan.script,
        registry: registry.host,
        resources: buildResources(budget, server.roles.includes("build")),
        timeoutSeconds,
        sealed: sealed.toString("base64"),
    });
    const credentials = [login.password, basicToken(login), git?.password ?? "", git?.privateKey ?? ""];
    return { payload, plan: { ...plan, credentials } };
}

async function gitCredential(appId: string, source: GitSource): Promise<AgentBuildSecrets["git"]> {
    if (source.sourceType === "GIT_SSH") {
        const privateKey = await appGitSshKeyService.getDecryptedPrivateKey(appId);
        if (!privateKey) throw new ServiceException("The App has no deploy key. Generate one in its Source settings.");
        return { username: null, password: null, privateKey, knownHosts: await appGitSshKeyService.knownHosts() };
    }
    if (!source.gitUsername || !source.gitToken) return null;
    return { username: source.gitUsername, password: source.gitToken, privateKey: null, knownHosts: null };
}

const buildQueueService = new BuildQueueService();
export default buildQueueService;

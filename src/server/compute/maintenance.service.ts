import type { MaintenanceComponent, Prisma } from "@prisma/client";
import type { OperatorMaintenanceView } from "@/shared/model/maintenance.model";
import { mapConcurrent } from "@/shared/utils/concurrency.utils";
import dataAccess from "../adapters/db.client";
import drainService from "../runtime/drain.service";
import { liveChanges } from "../utils/live-changes.utils";
import { eachApart } from "../utils/pass.utils";
import computeServerService from "./compute-server.service";
import {
    type Canary,
    componentsFor,
    fleetWaitsFor,
    type MaintenanceTarget,
    nextComponent,
    PHASE_LIMITS_MS,
    phaseTimeout,
    retryAfterMs,
} from "./maintenance.utils";
import { signalNodeWork } from "./node-work-signal.utils";
import serverAgentUpdateService from "./server-agent-update.service";
import serverBundleService from "./server-bundle.service";

/** Each run still takes its Compute's Servers one at a time. */
const MAX_RUNS = 4;
const RUNS_SHOWN = 20;
const ACTIVE_STEP_STATES = ["PENDING", "DRAINING", "UPDATING"] as const;
const FAILED_WORK = ["FAILED", "ROLLED_BACK"];
const MAINTAINED_SERVERS = { status: "ACTIVE" } satisfies Prisma.ComputeNodeWhereInput;

const stepSelect = {
    id: true,
    runId: true,
    nodeId: true,
    state: true,
    component: true,
    drained: true,
    phaseStartedAt: true,
    node: {
        select: {
            name: true,
            status: true,
            agentVersion: true,
            bundleVersion: true,
            bundleSha256: true,
            capabilities: true,
        },
    },
} satisfies Prisma.MaintenanceStepSelect;

type Step = Prisma.MaintenanceStepGetPayload<{ select: typeof stepSelect }>;
type Run = { id: string; computeId: string; platformVersion: string; bundleVersion: string };
type Wait = { waiting?: string };

/**
 * The canary Compute (FP_CANARY_COMPUTE_ID) takes each version first. A step that fails leaves the Server on what it
 * ran before: the Agent puts its previous binary, bundle or proxy back, and the run is tried again later.
 */
class MaintenanceService {
    async advance(now = new Date()) {
        const target = await serverBundleService.target();
        if (!target) return;
        await this.supersede(target, now);
        await this.retryRuns(target, now);
        await this.startRuns(target);
        const runs = await dataAccess.client.maintenanceRun.findMany({
            where: { state: "RUNNING" },
            select: { id: true, computeId: true, platformVersion: true, bundleVersion: true },
        });
        await mapConcurrent(runs, MAX_RUNS, (run) =>
            this.advanceRun(run, target, now)
                .then(() => liveChanges.publish({ topic: "compute", id: run.computeId }))
                .catch((error) => console.error(`[Maintenance] Run ${run.id} could not advance.`, error)),
        );
    }

    /** A Server that drained for its step takes Apps again. */
    private async supersede(target: MaintenanceTarget, now: Date) {
        const stale = await dataAccess.client.maintenanceRun.findMany({
            where: { state: "RUNNING", bundleVersion: { not: target.bundleVersion } },
            select: { id: true, computeId: true, steps: { where: { state: { in: [...ACTIVE_STEP_STATES] } } } },
        });
        await eachApart(
            stale.filter(({ steps }) => !steps.some(({ state }) => state === "UPDATING")),
            1,
            ({ id }) => `[Maintenance] Run ${id} was not superseded.`,
            async (run) => {
                for (const step of run.steps.filter(({ drained }) => drained))
                    await drainService.stop(run.computeId, step.nodeId);
                await dataAccess.client.maintenanceStep.updateMany({
                    where: { runId: run.id, state: { in: ["PENDING", "DRAINING"] } },
                    data: { state: "SKIPPED", drained: false, finishedAt: now },
                });
                await dataAccess.client.maintenanceRun.update({
                    where: { id: run.id },
                    data: { state: "SUPERSEDED", finishedAt: now },
                });
            },
        );
    }

    /** From the Server that failed on; those before it have the version. */
    private async retryRuns(target: MaintenanceTarget, now: Date) {
        const failed = await dataAccess.client.maintenanceRun.findMany({
            where: { state: "FAILED", bundleVersion: target.bundleVersion, compute: { status: "READY" } },
            select: {
                id: true,
                attempts: true,
                finishedAt: true,
                platformVersion: true,
                steps: { where: { state: { in: ["PENDING", "FAILED"] } }, select: { id: true, nodeId: true } },
            },
        });
        const due = failed.filter(
            ({ attempts, finishedAt }) => now.getTime() - (finishedAt?.getTime() ?? 0) >= retryAfterMs(attempts),
        );
        await eachApart(
            due,
            1,
            ({ id }) => `[Maintenance] Run ${id} was not tried again.`,
            async ({ id, platformVersion, steps }) => {
                await serverAgentUpdateService.forgetFailed(
                    steps.map(({ nodeId }) => nodeId),
                    platformVersion,
                );
                await dataAccess.client.$transaction([
                    dataAccess.client.maintenanceStep.updateMany({
                        where: { id: { in: steps.map((step) => step.id) } },
                        data: { state: "PENDING", component: null, error: null, finishedAt: null, phaseStartedAt: now },
                    }),
                    dataAccess.client.maintenanceRun.updateMany({
                        where: { id, state: "FAILED" },
                        data: { state: "RUNNING", attempts: { increment: 1 }, finishedAt: null },
                    }),
                ]);
            },
        );
    }

    private async startRuns(target: MaintenanceTarget) {
        const running = await dataAccess.client.maintenanceRun.count({ where: { state: "RUNNING" } });
        if (running >= MAX_RUNS) return;
        const canary = await this.canary(target);
        const fleetMay = fleetWaitsFor(canary, target.bundleVersion) === null;
        const computes = await dataAccess.client.compute.findMany({
            where: {
                status: "READY",
                maintenanceRuns: { none: { bundleVersion: target.bundleVersion } },
            },
            select: {
                id: true,
                nodes: { where: MAINTAINED_SERVERS, select: maintainedSelect, orderBy: { name: "asc" } },
            },
            orderBy: { createdAt: "asc" },
        });
        const canaryId = canaryComputeId();
        const due = computes
            .filter(({ id }) => id === canaryId || fleetMay)
            .sort((a, b) => Number(b.id === canaryId) - Number(a.id === canaryId));
        let slots = MAX_RUNS - running;
        await eachApart(
            due,
            1,
            ({ id }) => `[Maintenance] The run of Compute ${id} did not start.`,
            async ({ id, nodes }) => {
                const behind = nodes.filter((node) => componentsFor(node, target).length > 0);
                if (slots === 0 || behind.length === 0) return;
                await this.createRun(id, target, id === canaryId, behind);
                slots -= 1;
            },
        );
    }

    private async createRun(computeId: string, target: MaintenanceTarget, canary: boolean, nodes: { id: string }[]) {
        await dataAccess.client.maintenanceRun
            .create({
                data: {
                    computeId,
                    platformVersion: target.platformVersion,
                    bundleVersion: target.bundleVersion,
                    canary,
                    steps: { create: nodes.map(({ id }, position) => ({ nodeId: id, position })) },
                },
            })
            // Another worker started it first.
            .catch((error) => {
                if ((error as { code?: string }).code !== "P2002") throw error;
            });
    }

    private async canary(target: MaintenanceTarget): Promise<Canary> {
        const id = canaryComputeId();
        if (!id) return { configured: false };
        const compute = await dataAccess.client.compute.findUnique({
            where: { id },
            select: {
                name: true,
                status: true,
                nodes: { where: MAINTAINED_SERVERS, select: maintainedSelect },
                maintenanceRuns: { where: { bundleVersion: target.bundleVersion }, select: { state: true } },
            },
        });
        if (!compute) return { configured: true, name: null, ready: false, behind: true, run: null };
        return {
            configured: true,
            name: compute.name,
            ready: compute.status === "READY",
            behind: compute.nodes.some((node) => componentsFor(node, target).length > 0),
            run: compute.maintenanceRuns[0]?.state ?? null,
        };
    }

    private async advanceRun(run: Run, target: MaintenanceTarget, now: Date) {
        if (run.bundleVersion === target.bundleVersion && run.platformVersion !== target.platformVersion) {
            // A later release issued the same Fastploy OS again: its files are the ones the control plane keeps.
            await dataAccess.client.maintenanceRun.update({
                where: { id: run.id },
                data: { platformVersion: target.platformVersion },
            });
            run.platformVersion = target.platformVersion;
        }
        const step = await dataAccess.client.maintenanceStep.findFirst({
            where: { runId: run.id, state: { in: [...ACTIVE_STEP_STATES] } },
            orderBy: { position: "asc" },
            select: stepSelect,
        });
        if (!step) return finishRun(run.id, "COMPLETED", null);
        const timedOut = now.getTime() - (await phaseStart(run.id, step)).getTime() > limitOf(step);
        if (step.state === "PENDING") return this.startStep(run, step, target, now, timedOut);
        if (step.state === "DRAINING") return this.drain(run, step, target, now, timedOut);
        return this.update(run, step, target, now, timedOut);
    }

    /**
     * Volume Apps and databases stay, since containerd keeps running containers while it restarts and the proxy hands
     * its listeners over.
     */
    private async startStep(run: Run, step: Step, target: MaintenanceTarget, now: Date, timedOut: boolean) {
        const first = step.node.status === "ACTIVE" ? nextComponent(step.node, target, null) : null;
        if (!first) return updateStep(step.id, { state: "SKIPPED", finishedAt: now });
        const { waiting, drain } = await this.startCheck(run.computeId, step);
        if (timedOut) return this.failStep(run, step, phaseTimeout("PENDING", null, waiting));
        if (waiting) return;
        if (!drain) return this.beginUpdate(step, first, now);
        await drainService.start(run.computeId, step.nodeId);
        await updateStep(step.id, { state: "DRAINING", drained: true, phaseStartedAt: now });
    }

    private async startCheck(computeId: string, step: Step): Promise<Wait & { drain: boolean }> {
        const systemUpdates = await dataAccess.client.systemUpdateRun.count({ where: { computeId, state: "RUNNING" } });
        if (systemUpdates > 0) return { waiting: "A System update runs on this Compute.", drain: false };
        const servers = await computeServerService.getServerInfo(computeId);
        if (!servers.find(({ name }) => name === step.node.name)?.connected) {
            return { waiting: "Its Agent is not connected.", drain: false };
        }
        const others = servers.filter(({ name }) => name !== step.node.name);
        if (!others.some(({ roles }) => roles.includes("general"))) return { drain: false };
        const notReady = others.find(({ connected }) => !connected);
        if (notReady) return { waiting: `${notReady.name} is not connected to serve its Apps.`, drain: false };
        return { drain: true };
    }

    private async drain(run: Run, step: Step, target: MaintenanceTarget, now: Date, timedOut: boolean) {
        const progress = await drainService.progress(run.computeId, step.nodeId, { moveVolumes: false });
        if (!progress.done) {
            if (progress.failed) return this.failStep(run, step, progress.failed);
            if (timedOut) return this.failStep(run, step, phaseTimeout("DRAINING", null, progress.waiting));
            return;
        }
        const first = nextComponent(step.node, target, null);
        if (!first) return this.finishStep(run, step, now);
        await this.beginUpdate(step, first, now);
    }

    private async beginUpdate(step: Step, component: MaintenanceComponent, now: Date) {
        await updateStep(step.id, { state: "UPDATING", component, phaseStartedAt: now });
        signalNodeWork(step.nodeId);
    }

    private async update(run: Run, step: Step, target: MaintenanceTarget, now: Date, timedOut: boolean) {
        const component = step.component ?? "AGENT";
        const { done, error, waiting } = await this.componentState(run, step, target, component);
        if (error) return this.failStep(run, step, error);
        if (!done) {
            if (timedOut) return this.failStep(run, step, phaseTimeout("UPDATING", component, waiting));
            return;
        }
        const node = await dataAccess.client.computeNode.findUniqueOrThrow({
            where: { id: step.nodeId },
            select: maintainedSelect,
        });
        const next = nextComponent(node, target, component);
        if (next) return this.beginUpdate(step, next, now);
        await this.finishStep(run, step, now);
    }

    private componentState(run: Run, step: Step, target: MaintenanceTarget, component: MaintenanceComponent) {
        if (component === "AGENT") return agentState(run, step);
        if (component === "RUNTIME") return runtimeState(step, target);
        return proxyState(step);
    }

    private async finishStep(run: Run, step: Step, now: Date) {
        if (step.drained) await drainService.stop(run.computeId, step.nodeId);
        await updateStep(step.id, { state: "DONE", drained: false, finishedAt: now });
    }

    /** The Agent already put back what the step changed; the Server takes Apps again, and the run stops. */
    private async failStep(run: Run, step: Step, error: string) {
        if (step.drained) {
            await drainService
                .stop(run.computeId, step.nodeId)
                .catch((cause) => console.warn("[Maintenance] Server not reopened for Apps", cause));
        }
        await updateStep(step.id, { state: "FAILED", drained: false, error, finishedAt: new Date() });
        await finishRun(run.id, "FAILED", `${step.node.name}: ${error}`);
    }

    /**
     * An older bundle installs only in a Fastploy OS update step; a never-installed bundle or one re-issued at the same
     * version installs at once.
     */
    async installsBundle(server: { id: string; bundleVersion: string | null }, version: string) {
        if (server.bundleVersion === null || server.bundleVersion === version) return true;
        return (await this.updating(server.id, "RUNTIME")) !== null;
    }

    async proxyUpgradeFor(serverId: string): Promise<{ source: string; version: string } | null> {
        const step = await this.updating(serverId, "PROXY");
        if (!step) return null;
        return { source: proxySource(step), version: step.run.bundleVersion };
    }

    private updating(serverId: string, component: MaintenanceComponent) {
        return dataAccess.client.maintenanceStep.findFirst({
            where: { nodeId: serverId, state: "UPDATING", component, run: { state: "RUNNING" } },
            select: { id: true, phaseStartedAt: true, run: { select: { bundleVersion: true } } },
        });
    }

    async updatingOn(computeId: string) {
        const steps = await dataAccess.client.maintenanceStep.count({
            where: { state: { in: ["DRAINING", "UPDATING"] }, run: { computeId, state: "RUNNING" } },
        });
        return steps > 0;
    }

    async getView(): Promise<OperatorMaintenanceView> {
        const target = await serverBundleService.target();
        const runs = await dataAccess.client.maintenanceRun.findMany({
            orderBy: { createdAt: "desc" },
            take: RUNS_SHOWN,
            select: {
                id: true,
                bundleVersion: true,
                platformVersion: true,
                canary: true,
                state: true,
                lastError: true,
                createdAt: true,
                finishedAt: true,
                compute: { select: { name: true } },
                steps: {
                    orderBy: { position: "asc" },
                    select: {
                        id: true,
                        state: true,
                        component: true,
                        error: true,
                        finishedAt: true,
                        node: { select: { name: true, drainWaitingFor: true } },
                    },
                },
            },
        });
        return {
            target: target ? { platformVersion: target.platformVersion, version: target.bundleVersion } : null,
            fleetWaitingFor: target ? fleetWaitsFor(await this.canary(target), target.bundleVersion) : null,
            runs: runs.map(({ compute, steps, ...run }) => ({
                ...run,
                computeName: compute.name,
                steps: steps.map(({ node, ...step }) => ({
                    ...step,
                    serverName: node.name,
                    waitingFor: step.state === "DRAINING" ? node.drainWaitingFor : null,
                })),
            })),
        };
    }
}

type ComponentState = Wait & { done?: boolean; error?: string };

async function agentState(run: Run, step: Step): Promise<ComponentState> {
    const task = await serverAgentUpdateService.taskFor(step.nodeId, run.platformVersion);
    if (!task) await serverAgentUpdateService.queueFor(step.nodeId, run.platformVersion);
    if (task?.status === "SUCCEEDED") return { done: true };
    if (task?.status === "ROLLED_BACK" || task?.status === "FAILED") {
        return { error: `The Agent ${task.version} did not take over: ${task.lastError ?? "no reason given"}` };
    }
    return { waiting: "Its Agent has not confirmed the update yet." };
}

async function runtimeState(step: Step, target: MaintenanceTarget): Promise<ComponentState> {
    if (step.node.bundleSha256 === target.bundleSha256) return { done: true };
    const failed = await failedWork(step, "bundle.apply");
    if (failed) return { error: failed.error ?? "The Server bundle could not be installed." };
    return { waiting: "It has not installed the Server bundle yet." };
}

async function proxyState(step: Step): Promise<ComponentState> {
    const item = await dataAccess.client.agentWork.findFirst({
        where: { serverId: step.nodeId, kind: "proxy.upgrade", source: proxySource(step) },
        select: { state: true, error: true },
    });
    if (item?.state === "SUCCEEDED") return { done: true };
    if (item && FAILED_WORK.includes(item.state))
        return { error: item.error ?? "The new fastploy-proxy did not take over." };
    return { waiting: "Its proxy has not taken the new version yet." };
}

const maintainedSelect = {
    id: true,
    agentVersion: true,
    bundleVersion: true,
    capabilities: true,
} satisfies Prisma.ComputeNodeSelect;

function canaryComputeId() {
    return process.env.FP_CANARY_COMPUTE_ID?.trim() || null;
}

function proxySource(step: { id: string; phaseStartedAt: Date }) {
    return `${step.id}:${step.phaseStartedAt.toISOString()}`;
}

function failedWork(step: Step, kind: string) {
    return dataAccess.client.agentWork.findFirst({
        where: {
            serverId: step.nodeId,
            kind,
            state: { in: FAILED_WORK },
            finishedAt: { gte: step.phaseStartedAt },
        },
        orderBy: { finishedAt: "desc" },
        select: { error: true },
    });
}

function limitOf(step: Step) {
    return PHASE_LIMITS_MS[step.state as keyof typeof PHASE_LIMITS_MS];
}

/**
 * A waiting step's time starts when the step before it finished, so a slow drain on one Server does not use up the next
 * one's wait.
 */
async function phaseStart(runId: string, step: Step) {
    if (step.state !== "PENDING") return step.phaseStartedAt;
    const previous = await dataAccess.client.maintenanceStep.findFirst({
        where: { runId, finishedAt: { not: null } },
        orderBy: { finishedAt: "desc" },
        select: { finishedAt: true },
    });
    const finishedAt = previous?.finishedAt;
    return finishedAt && finishedAt > step.phaseStartedAt ? finishedAt : step.phaseStartedAt;
}

function updateStep(id: string, data: Prisma.MaintenanceStepUpdateInput) {
    return dataAccess.client.maintenanceStep.update({ where: { id }, data });
}

function finishRun(id: string, state: "COMPLETED" | "FAILED", lastError: string | null) {
    return dataAccess.client.maintenanceRun.update({
        where: { id },
        data: { state, lastError, finishedAt: new Date() },
    });
}

const maintenanceService = new MaintenanceService();
export default maintenanceService;

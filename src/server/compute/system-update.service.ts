import { Prisma } from "@prisma/client";
import { serverSecurityReportZodModel } from "@/shared/model/server-security-report.model";
import { ServiceException } from "@/shared/model/service.exception.model";
import {
    type SystemUpdateAction,
    type SystemUpdateRunView,
    type SystemUpdateSettingsModel,
    type SystemUpdatesView,
    systemUpdateSettingsZodModel,
} from "@/shared/model/system-updates.model";
import { mapConcurrent } from "@/shared/utils/concurrency.utils";
import { bootTarget, needsRestart, skippedKernels, unbootableKernelNote } from "@/shared/utils/kernel-choice.utils";
import { currentWindowStart, isFirstWindowOfMonth, nextWindowStart } from "@/shared/utils/restart-window.utils";
import dataAccess from "../adapters/db.client";
import { alertEmailRecipients } from "../alerts/alert.service";
import { isEmailDeliveryEnabled } from "../config/platform-config";
import { restartNoticeEmail } from "../emails/restart-notice-email";
import emailService from "../platform/email.service";
import drainService from "../runtime/drain.service";
import workloadDesiredService from "../runtime/workload-desired.service";
import { liveChanges } from "../utils/live-changes.utils";
import { eachApart } from "../utils/pass.utils";
import { tryWithSessionLock, withSessionLock } from "../utils/pg-lock.utils";
import { configuredPublicOrigin } from "../utils/public-origin.utils";
import { isAtLeast } from "./agent-version.utils";
import computeServerService from "./compute-server.service";
import entranceService from "./entrance.service";
import { failedKernels, recordFailedKernel } from "./failed-kernel.utils";
import maintenanceService from "./maintenance.service";
import { signalNodeWork } from "./node-work-signal.utils";
import { restartCheck } from "./restart-check.utils";
import securityPolicyService from "./security-policy.service";
import { signalSystemUpdate } from "./system-update-signal.utils";

const OFFLINE_AFTER_MS = 2 * 60_000;
const PHASE_LIMITS_MS: Record<string, number> = {
    PENDING: 30 * 60_000,
    RUNNING: 90 * 60_000,
    RESTARTING: 45 * 60_000,
    CHECKING: 10 * 60_000,
    COMMITTING: 15 * 60_000,
    SETTLING: 45 * 60_000,
};
const ACTIVE_STEP_STATES = ["PENDING", "RUNNING", "RESTARTING", "CHECKING", "COMMITTING", "SETTLING"];
const OPERATION_STATES = ["RUNNING", "COMMITTING"];
const KERNEL_CHOICE_AGENT = "0.7.0";
const RUNTIME_CHECK = "runtime.check";
const RUNS_SHOWN = 10;
const DAY_MS = 24 * 3_600_000;
/** Each Compute still takes its Servers one at a time. */
const COMPUTE_CONCURRENCY = 4;

const stepSelect = {
    id: true,
    runId: true,
    nodeId: true,
    action: true,
    state: true,
    drained: true,
    bootIdBefore: true,
    kernelBefore: true,
    kernelTarget: true,
    rollbackReason: true,
    runtimeCheckedAt: true,
    runtimeCheckError: true,
    phaseStartedAt: true,
    node: {
        select: {
            computeId: true,
            name: true,
            status: true,
            lastSeenAt: true,
            agentVersion: true,
            capabilities: true,
            unbootableKernel: true,
            securityReport: { select: { facts: true } },
            eventCursor: { select: { heartbeatAt: true, runtimeHealthy: true, workloadsRevision: true } },
        },
    },
} satisfies Prisma.SystemUpdateStepSelect;

const windowPolicySelect = {
    computeId: true,
    automaticRestarts: true,
    monthlyUpdates: true,
    restartDay: true,
    restartHour: true,
    timeZone: true,
} satisfies Prisma.ComputeSecurityPolicySelect;

const noticePolicySelect = {
    computeId: true,
    restartDay: true,
    restartHour: true,
    timeZone: true,
    restartNoticeSentFor: true,
    compute: { select: { name: true, organization: { select: { id: true, name: true } } } },
} satisfies Prisma.ComputeSecurityPolicySelect;

type Step = Prisma.SystemUpdateStepGetPayload<{ select: typeof stepSelect }>;
type WindowPolicy = Prisma.ComputeSecurityPolicyGetPayload<{ select: typeof windowPolicySelect }>;
type NoticePolicy = Prisma.ComputeSecurityPolicyGetPayload<{ select: typeof noticePolicySelect }>;
type RunRef = { id: string; computeId: string };
type NewStep = { nodeId: string; action: SystemUpdateAction };
/** `unbooted` names the kernel a restart named that did not boot, and the one the Server came back on. */
type OperationResult = {
    id: string;
    state: "SUCCEEDED" | "FAILED" | "RESTARTING";
    output?: string;
    error?: string;
    unbooted?: { kernel: string; running: string };
};

const runLock = (runId: string) => `fastploy:system-update-run:${runId}`;

class SystemUpdateService {
    async saveSettings(computeId: string, input: SystemUpdateSettingsModel) {
        const settings = systemUpdateSettingsZodModel.parse(input);
        await securityPolicyService.getPolicy(computeId);
        await dataAccess.client.computeSecurityPolicy.update({ where: { computeId }, data: settings });
        const nodes = await dataAccess.client.computeNode.findMany({
            where: { computeId, status: "ACTIVE" },
            select: { id: true },
        });
        for (const { id } of nodes) signalNodeWork(id);
    }

    async start(computeId: string, action: SystemUpdateAction, nodeId: string | null, requestedByEmail: string) {
        const nodes = await activeNodes(computeId);
        const targets = nodeId ? nodes.filter((node) => node.id === nodeId) : nodes;
        if (targets.length === 0) throw new ServiceException("That Server is not part of this Compute.");
        await this.createRun(
            computeId,
            { trigger: "MANUAL", requestedByEmail },
            targets.map((node) => ({ nodeId: node.id, action })),
        );
        // A Restart someone chose tries a kernel that did not boot there again.
        if (action === "RESTART") {
            await dataAccess.client.computeNode.updateMany({
                where: { id: { in: targets.map(({ id }) => id) } },
                data: { unbootableKernel: null },
            });
        }
        liveChanges.publish({ topic: "compute", id: computeId });
    }

    /** All updates in the first window of a month, then a restart of each Server that needs one. */
    async startDueWindows(now = new Date()) {
        const policies = await dataAccess.client.computeSecurityPolicy.findMany({
            where: {
                OR: [{ automaticRestarts: true }, { monthlyUpdates: true }],
                compute: { status: "READY" },
            },
            select: windowPolicySelect,
        });
        await eachApart(
            policies,
            COMPUTE_CONCURRENCY,
            ({ computeId }) => `[SystemUpdates] The window of Compute ${computeId} did not start.`,
            (policy) => this.startWindow(policy, now),
        );
    }

    private async startWindow(policy: WindowPolicy, now: Date) {
        const window = { day: policy.restartDay, hour: policy.restartHour, timeZone: policy.timeZone };
        const windowStart = currentWindowStart(now, window);
        if (!windowStart) return;
        const nodes = await activeNodes(policy.computeId);
        const monthly = policy.monthlyUpdates && isFirstWindowOfMonth(windowStart, policy.timeZone);
        const steps: NewStep[] = [
            ...(monthly ? nodes.map((node) => ({ nodeId: node.id, action: "UPDATE_ALL" as const })) : []),
            ...(policy.automaticRestarts
                ? nodes.map((node) => ({ nodeId: node.id, action: "RESTART_IF_NEEDED" as const }))
                : []),
        ];
        if (steps.length === 0) return;
        await this.createRun(policy.computeId, { trigger: "WINDOW", windowStart }, steps).catch((error) => {
            // The window already has its run, or a run started by hand is still going.
            if (!isUniqueViolation(error) && !(error instanceof ServiceException)) throw error;
        });
    }

    private async createRun(
        computeId: string,
        run: { trigger: "MANUAL" | "WINDOW"; requestedByEmail?: string; windowStart?: Date },
        steps: NewStep[],
    ) {
        await dataAccess.client.$transaction(async (tx) => {
            await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`fastploy:system-update:${computeId}`}, 0))`;
            const running = await tx.systemUpdateRun.count({ where: { computeId, state: "RUNNING" } });
            if (running > 0) throw new ServiceException("A system update is already running on this Compute.");
            await tx.systemUpdateRun.create({
                data: {
                    computeId,
                    ...run,
                    steps: { create: steps.map((step, position) => ({ ...step, position })) },
                },
            });
        });
    }

    async isRunning(computeId: string) {
        return (await dataAccess.client.systemUpdateRun.count({ where: { computeId, state: "RUNNING" } })) > 0;
    }

    /** Leaves out a run another pass holds, which may still be moving Apps off a Server. */
    async advanceRuns(now = new Date()) {
        await this.advanceAll({}, (run) => tryWithSessionLock(runLock(run.id), () => this.advance(run, now)));
    }

    /**
     * What the Compute's run waited for was reported. It waits for a pass that holds the run, which may have read the
     * step before this report.
     */
    async reported(computeId: string) {
        await this.advanceAll({ computeId }, (run) =>
            withSessionLock(runLock(run.id), () => this.advance(run, new Date())),
        );
    }

    private async advanceAll(where: Prisma.SystemUpdateRunWhereInput, advance: (run: RunRef) => Promise<unknown>) {
        const runs = await dataAccess.client.systemUpdateRun.findMany({
            where: { ...where, state: "RUNNING" },
            select: { id: true, computeId: true },
        });
        await mapConcurrent(runs, COMPUTE_CONCURRENCY, (run) =>
            advance(run)
                .then(() => liveChanges.publish({ topic: "compute", id: run.computeId }))
                .catch((error) => console.error(`[SystemUpdates] Run ${run.id} could not advance.`, error)),
        );
    }

    private async advance(run: RunRef, now: Date) {
        const step = await dataAccess.client.systemUpdateStep.findFirst({
            where: { runId: run.id, state: { in: ACTIVE_STEP_STATES } },
            orderBy: { position: "asc" },
            select: stepSelect,
        });
        if (!step) return finishRun(run.id, "COMPLETED", null);
        const timedOut = now.getTime() - (await phaseStart(run.id, step)).getTime() > PHASE_LIMITS_MS[step.state];
        if (step.state === "PENDING") return this.startStep(run, step, now, timedOut);
        if (step.state === "RESTARTING") return this.finishRestart(step, timedOut, run);
        if (step.state === "CHECKING") return this.checkBoot(run, step, now, timedOut);
        if (step.state === "SETTLING") return this.settle(run, step, timedOut);
        if (timedOut) return this.failStep(run, step, phaseTimeout(step.state));
    }

    private async startStep(run: RunRef, step: Step, now: Date, timedOut: boolean) {
        const report = readReport(step);
        const failed = skippedKernels(await failedKernels(run.computeId), step.node.unbootableKernel);
        if (!stepNeeded(step, report, failed)) return updateStep(step.id, { state: "SKIPPED", finishedAt: now });
        const { waiting, drain, cannot } = await this.startCheck(run.computeId, step, now);
        if (cannot) return this.failStep(run, step, cannot);
        if (timedOut) return this.failStep(run, step, phaseTimeout("PENDING", waiting));
        if (waiting) return;
        const drained = drain || step.drained;
        if (drained && !step.drained) {
            await computeServerService.setNodeStatus(run.computeId, step.node.name, false);
            await publishEntrances(run.computeId);
            await updateStep(step.id, { drained: true });
        }
        // The restart stops the Server's proxy: only once no resolver sends visitors there.
        if (drained && !(await entranceService.mayLeave(step.nodeId, now))) return;
        // What is left are the Apps that keep their data here: they serve until the restart, and restart with the Server.
        if (drained) await computeServerService.withdrawEndpoints(run.computeId, step.node.name);
        await updateStep(step.id, {
            state: "RUNNING",
            drained,
            bootIdBefore: report?.bootId ?? null,
            phaseStartedAt: now,
            ...restartKernels(step, report, failed),
        });
        signalNodeWork(step.nodeId);
    }

    /**
     * Volume Apps and databases stay and restart with the Server: copying their data away would keep them stopped
     * longer than the restart.
     */
    private async startCheck(
        computeId: string,
        step: Step,
        now: Date,
    ): Promise<{ waiting?: string; drain: boolean; cannot?: string }> {
        if (!step.node.lastSeenAt || now.getTime() - step.node.lastSeenAt.getTime() > OFFLINE_AFTER_MS) {
            return { waiting: "Its Server Agent is offline.", drain: false };
        }
        if (await maintenanceService.updatingOn(computeId)) {
            return { waiting: "A Fastploy OS update is updating a Server of this Compute.", drain: false };
        }
        if (!isRestart(step.action)) return { drain: false };
        const servers = await computeServerService.getServerInfo(computeId);
        const others = servers.filter(({ name }) => name !== step.node.name);
        if (!others.some(({ roles }) => roles.includes("general"))) return { drain: false };
        const notReady = others.find(({ connected }) => !connected);
        if (notReady) return { waiting: `${notReady.name} is not connected to serve its Apps.`, drain: true };
        await drainService.start(computeId, step.nodeId);
        const progress = await drainService.progress(computeId, step.nodeId, { moveVolumes: false });
        if (progress.done) return { drain: true };
        return { waiting: progress.waiting, drain: true, cannot: progress.failed };
    }

    /** It takes no Apps until it passes. */
    private async finishRestart(step: Step, timedOut: boolean, run: RunRef) {
        const waiting = await this.restartWait(run.computeId, step);
        if (timedOut) return this.failStep(run, step, phaseTimeout("RESTARTING", waiting));
        if (waiting) return;
        await updateStep(step.id, {
            state: "CHECKING",
            phaseStartedAt: new Date(),
            runtimeCheckedAt: null,
            runtimeCheckError: null,
        });
        signalNodeWork(step.nodeId);
    }

    private async restartWait(computeId: string, step: Step) {
        const report = readReport(step);
        if (!report || report.bootId === step.bootIdBefore) return "It has not reported a new boot.";
        if (!(await restartReported(step))) return "Its Agent has not reported the restart.";
        const servers = await computeServerService.getServerInfo(computeId);
        if (!servers.find(({ name }) => name === step.node.name)?.connected) return "It is not connected.";
        return undefined;
    }

    /** A Server that fails on a new kernel goes back to the kernel it ran before. */
    private async checkBoot(run: RunRef, step: Step, now: Date, timedOut: boolean) {
        const probe = step.node.capabilities.includes(RUNTIME_CHECK)
            ? { checkedAt: step.runtimeCheckedAt, error: step.runtimeCheckError }
            : null;
        const result = restartCheck(step.node.eventCursor, step.phaseStartedAt, now, probe);
        if (result.state === "PASSED") return this.passed(run, step);
        if (result.state === "FAILED") return this.checkFailed(run, step, result, now);
        const waiting = probe && !probe.checkedAt ? "Its Agent has not answered the runtime check." : undefined;
        if (timedOut) return this.failStep(run, step, phaseTimeout("CHECKING", waiting));
        // The check goes out only after a heartbeat, which may be what brought this pass here.
        if (waiting) signalNodeWork(step.nodeId);
    }

    private async passed(run: RunRef, step: Step) {
        const running = readReport(step)?.kernel.running;
        if (step.rollbackReason) {
            // Back on its earlier kernel the Server passes, so the kernel it tried was the cause.
            await recordFailedKernel(run.computeId, step.kernelTarget, step.rollbackReason);
        } else if (running && running === step.kernelTarget && running !== step.kernelBefore && choosesKernel(step)) {
            await updateStep(step.id, { state: "COMMITTING", phaseStartedAt: new Date() });
            signalNodeWork(step.nodeId);
            return;
        }
        await this.reopen(run, step);
    }

    /** Otherwise the step fails, and the Server stays closed to Apps, since they could not run on it. */
    private async checkFailed(run: RunRef, step: Step, result: { reason: string }, now: Date) {
        const report = readReport(step);
        const running = report?.kernel.running;
        if (canGoBack(step, running, await failedKernels(run.computeId))) {
            await updateStep(step.id, {
                state: "RUNNING",
                rollbackReason: `Kernel ${running} failed Fastploy's check after the restart. ${result.reason}`,
                bootIdBefore: report?.bootId ?? null,
                phaseStartedAt: now,
            });
            signalNodeWork(step.nodeId);
            return;
        }
        const error = step.rollbackReason
            ? `${step.rollbackReason} Back on kernel ${running}, the check failed too, so the kernel may not be the cause: ${result.reason}`
            : result.reason;
        return this.failStep(
            run,
            step,
            `${error} Fastploy keeps the Server closed to Apps; a restart that passes the check opens it again.`,
            { reopen: false },
        );
    }

    private async reopen(run: RunRef, step: Step) {
        await this.reopenServer(run, step);
        await updateStep(step.id, { state: "SETTLING", drained: false, phaseStartedAt: new Date() });
    }

    private async reopenServer(run: RunRef, step: Step) {
        if (step.drained) {
            await computeServerService.restoreEndpoints(run.computeId, step.node.name);
            await publishEntrances(run.computeId);
        }
        if (isRestart(step.action)) await drainService.stop(run.computeId, step.nodeId);
    }

    private async settle(run: RunRef, step: Step, timedOut: boolean) {
        const waiting = await appsWaiting(step);
        if (timedOut) return this.failStep(run, step, phaseTimeout("SETTLING", waiting));
        if (waiting) return;
        if (step.rollbackReason) {
            return this.failStep(
                run,
                step,
                `${step.rollbackReason} The Server went back to kernel ${step.kernelBefore}, and no Server of this Compute will boot ${step.kernelTarget} again.`,
            );
        }
        await updateStep(step.id, { state: "DONE", finishedAt: new Date() });
        signalSystemUpdate(run.computeId);
    }

    private async failStep(run: RunRef, step: Step, error: string, { reopen = true } = {}) {
        if (reopen) {
            // Apps may use the Server again whether or not the step worked; a Server kept closed only costs capacity.
            await this.reopenServer(run, step).catch((cause) =>
                console.warn("[SystemUpdates] Server not reopened for Apps", cause),
            );
        }
        await updateStep(step.id, { state: "FAILED", drained: false, error, finishedAt: new Date() });
        await finishRun(run.id, "FAILED", `${step.node.name}: ${error}`);
    }

    /** A one-Server Compute is down while its Server restarts. Each window is announced once. */
    async sendRestartNotices(now = new Date()) {
        const policies = await dataAccess.client.computeSecurityPolicy.findMany({
            where: { automaticRestarts: true, compute: { status: "READY" } },
            select: noticePolicySelect,
        });
        await eachApart(
            policies,
            COMPUTE_CONCURRENCY,
            ({ computeId }) => `[SystemUpdates] The restart notice of Compute ${computeId} was not sent.`,
            (policy) => this.sendRestartNotice(policy, now),
        );
    }

    private async sendRestartNotice(policy: NoticePolicy, now: Date) {
        const next = nextWindowStart(now, {
            day: policy.restartDay,
            hour: policy.restartHour,
            timeZone: policy.timeZone,
        });
        if (next.getTime() - now.getTime() > DAY_MS || policy.restartNoticeSentFor?.getTime() === next.getTime()) {
            return;
        }
        const nodes = await dataAccess.client.computeNode.findMany({
            where: { computeId: policy.computeId, status: "ACTIVE" },
            select: { name: true, unbootableKernel: true, securityReport: { select: { facts: true } } },
        });
        const [only] = nodes;
        const skipped = skippedKernels(await failedKernels(policy.computeId), only?.unbootableKernel);
        if (nodes.length !== 1 || !needsRestart(parseReport(only.securityReport?.facts), skipped)) return;
        await sendNotice(policy, only.name, next);
        await dataAccess.client.computeSecurityPolicy.update({
            where: { computeId: policy.computeId },
            data: { restartNoticeSentFor: next },
        });
    }

    /**
     * A kernel that does not come up hands the Server back: the restart boots the new kernel once while every boot
     * meanwhile uses the old one.
     */
    async operationFor(nodeId: string) {
        const step = await dataAccess.client.systemUpdateStep.findFirst({
            where: { nodeId, state: { in: OPERATION_STATES }, run: { state: "RUNNING" } },
            select: stepSelect,
        });
        if (!step) return null;
        if (step.state === "COMMITTING") return { id: step.id, action: "SET_BOOT_KERNEL", kernel: step.kernelTarget };
        if (!isRestart(step.action)) return { id: step.id, action: step.action };
        return { id: step.id, action: "RESTART", ...(await restartBoot(step)) };
    }

    /** The restart's item stays while its Server is away, so the Agent that comes back reports how it went. */
    async restartingFor(nodeId: string) {
        const step = await dataAccess.client.systemUpdateStep.findFirst({
            where: { nodeId, state: "RESTARTING", run: { state: "RUNNING" } },
            select: { id: true },
        });
        return step && { id: step.id, action: "RESTART" };
    }

    /** A runtime still starting after the boot is the heartbeat's to wait for, not the check's. */
    async runtimeCheckFor(nodeId: string): Promise<{ source: string } | null> {
        const step = await dataAccess.client.systemUpdateStep.findFirst({
            where: { nodeId, state: "CHECKING", runtimeCheckedAt: null, run: { state: "RUNNING" } },
            select: {
                id: true,
                phaseStartedAt: true,
                node: { select: { eventCursor: { select: { heartbeatAt: true, runtimeHealthy: true } } } },
            },
        });
        const cursor = step?.node.eventCursor;
        if (!step || !cursor?.runtimeHealthy || !cursor.heartbeatAt || cursor.heartbeatAt <= step.phaseStartedAt) {
            return null;
        }
        return { source: runtimeCheckSource(step) };
    }

    async recordRuntimeCheck(nodeId: string, source: string, error: string | null) {
        const step = await dataAccess.client.systemUpdateStep.findFirst({
            where: { nodeId, state: "CHECKING", runtimeCheckedAt: null },
            select: { id: true, phaseStartedAt: true, run: { select: { computeId: true } } },
        });
        if (!step || runtimeCheckSource(step) !== source) return;
        await updateStep(step.id, { runtimeCheckedAt: new Date(), runtimeCheckError: error });
        signalSystemUpdate(step.run.computeId);
    }

    async recordOperationFor(nodeId: string, result: OperationResult): Promise<boolean> {
        const step = await dataAccess.client.systemUpdateStep.findFirst({
            where: { id: result.id, nodeId, state: { in: [...OPERATION_STATES, "RESTARTING"] } },
            select: { ...stepSelect, run: { select: { id: true, computeId: true } } },
        });
        if (!step) return false;
        const output = result.output?.slice(-8_192) || null;
        // The Agent that came back says the restart worked; the step's own boot check moves it on.
        if (step.state === "RESTARTING" && result.state !== "FAILED") {
            if (output) await updateStep(step.id, { output });
            signalSystemUpdate(step.run.computeId);
            return true;
        }
        // Taken once: a result told twice, or late, moves the step on from the phase it was read in only once.
        const { count } = await dataAccess.client.systemUpdateStep.updateMany({
            where: { id: step.id, state: step.state, phaseStartedAt: step.phaseStartedAt },
            data: { phaseStartedAt: new Date() },
        });
        if (count === 0) return true;
        if (step.state === "COMMITTING") {
            await this.recordCommit(step, result);
            return true;
        }
        if (result.state === "FAILED") {
            await updateStep(step.id, { output });
            await this.failStep(step.run, step, await failureOf(step.nodeId, result));
        } else if (result.state === "RESTARTING" || isRestart(step.action)) {
            // A restart that succeeded before its RESTARTING was heard is back already, which the boot check confirms.
            await updateStep(step.id, { state: "RESTARTING", output, phaseStartedAt: new Date() });
        } else {
            await updateStep(step.id, { state: "DONE", output, finishedAt: new Date() });
            signalSystemUpdate(step.run.computeId);
        }
        return true;
    }

    private async recordCommit(step: Step & { run: RunRef }, result: { state: string; error?: string }) {
        if (result.state === "SUCCEEDED") return this.reopen(step.run, step);
        await this.failStep(
            step.run,
            step,
            `The Server passed its check on kernel ${step.kernelTarget}, but could not make it the kernel every boot uses: ${result.error || "no reason given"}. It runs ${step.kernelTarget} until its next restart.`,
        );
    }

    async getView(computeId: string, now = new Date()): Promise<SystemUpdatesView> {
        const [policy, runs, nodes, failed] = await Promise.all([
            securityPolicyService.getPolicy(computeId),
            dataAccess.client.systemUpdateRun.findMany({
                where: { computeId },
                orderBy: { createdAt: "desc" },
                take: RUNS_SHOWN,
                select: {
                    id: true,
                    trigger: true,
                    requestedByEmail: true,
                    state: true,
                    lastError: true,
                    createdAt: true,
                    finishedAt: true,
                    steps: {
                        orderBy: { position: "asc" },
                        select: {
                            id: true,
                            action: true,
                            state: true,
                            error: true,
                            output: true,
                            finishedAt: true,
                            kernelBefore: true,
                            kernelTarget: true,
                            node: { select: { name: true, drainWaitingFor: true } },
                        },
                    },
                },
            }),
            dataAccess.client.computeNode.findMany({
                where: { computeId, status: "ACTIVE" },
                select: { id: true, name: true, unbootableKernel: true, securityReport: { select: { facts: true } } },
                orderBy: { name: "asc" },
            }),
            failedKernels(computeId),
        ]);
        const roles = new Map(
            (await computeServerService.getServerInfo(computeId)).map(({ name, roles }) => [name, roles]),
        );
        const settings = systemUpdateSettingsZodModel.parse(policy);
        const window = { day: settings.restartDay, hour: settings.restartHour, timeZone: settings.timeZone };
        return {
            settings,
            nextWindow:
                settings.automaticRestarts || settings.monthlyUpdates
                    ? nextWindowStart(now, window).toISOString()
                    : null,
            runs: runs.map((run) => ({
                ...run,
                trigger: run.trigger as SystemUpdateRunView["trigger"],
                state: run.state as SystemUpdateRunView["state"],
                createdAt: run.createdAt.toISOString(),
                finishedAt: run.finishedAt?.toISOString() ?? null,
                steps: run.steps.map(({ node, finishedAt, ...step }) => ({
                    ...step,
                    serverName: node.name,
                    waitingFor: run.state === "RUNNING" && step.state === "PENDING" ? node.drainWaitingFor : null,
                    action: step.action as SystemUpdateAction,
                    state: step.state as SystemUpdateRunView["steps"][number]["state"],
                    finishedAt: finishedAt?.toISOString() ?? null,
                })),
            })),
            serverOptions: nodes.map(({ id, name }) => ({ id, name, roles: roles.get(name) ?? [] })),
            kernelNotes: nodes.flatMap((node) => kernelNote(node, failed)),
        };
    }
}

function runtimeCheckSource(step: { id: string; phaseStartedAt: Date }) {
    return `${step.id}:${step.phaseStartedAt.toISOString()}`;
}

function activeNodes(computeId: string) {
    return dataAccess.client.computeNode.findMany({
        where: { computeId, status: "ACTIVE" },
        select: { id: true, name: true },
        orderBy: { name: "asc" },
    });
}

function readReport(step: Step) {
    return parseReport(step.node.securityReport?.facts);
}

function parseReport(facts: unknown) {
    const parsed = serverSecurityReportZodModel.safeParse(facts);
    return parsed.success ? parsed.data : undefined;
}

async function sendNotice(
    policy: {
        computeId: string;
        timeZone: string;
        compute: { name: string; organization: { id: string; name: string } };
    },
    serverName: string,
    windowStart: Date,
) {
    const organization = await dataAccess.client.organization.findUniqueOrThrow({
        where: { id: policy.compute.organization.id },
        select: {
            alertEmails: true,
            members: { where: alertEmailRecipients, select: { user: { select: { email: true } } } },
        },
    });
    if (!organization.alertEmails || !isEmailDeliveryEnabled()) return;
    const origin = configuredPublicOrigin();
    const email = await restartNoticeEmail({
        organizationName: policy.compute.organization.name,
        computeName: policy.compute.name,
        serverName,
        windowStart,
        timeZone: policy.timeZone,
        url: origin ? `${origin}/compute/${policy.computeId}?tabName=updates` : undefined,
    });
    await Promise.all(
        organization.members.map(({ user }) =>
            emailService
                .send(user.email, email)
                .catch((error) => console.warn("[SystemUpdates] Restart notice not sent", error)),
        ),
    );
}

function stepNeeded(step: Step, report: ReturnType<typeof readReport>, failed: ReadonlySet<string>) {
    if (step.node.status !== "ACTIVE") return false;
    return step.action !== "RESTART_IF_NEEDED" || needsRestart(report, failed);
}

function restartKernels(step: Step, report: ReturnType<typeof readReport>, failed: ReadonlySet<string>) {
    if (!isRestart(step.action) || !report) return {};
    return { kernelBefore: report.kernel.running, kernelTarget: bootTarget(report.kernel, failed) };
}

/** Going back boots the earlier kernel; a Server that ran a failed kernel falls back to the one it moves to. */
async function restartBoot(step: Step): Promise<{ kernel?: string; fallbackKernel?: string }> {
    if (!choosesKernel(step) || !step.kernelTarget) return {};
    if (step.rollbackReason && step.kernelBefore)
        return { kernel: step.kernelBefore, fallbackKernel: step.kernelBefore };
    const usable = step.kernelBefore && !(await failedKernels(step.node.computeId)).has(step.kernelBefore);
    return { kernel: step.kernelTarget, fallbackKernel: usable ? (step.kernelBefore as string) : step.kernelTarget };
}

function canGoBack(step: Step, running: string | undefined, failed: ReadonlySet<string>) {
    if (step.rollbackReason || !choosesKernel(step) || !step.kernelBefore) return false;
    return running !== step.kernelBefore && !failed.has(step.kernelBefore);
}

function isRestart(action: string) {
    return action === "RESTART" || action === "RESTART_IF_NEEDED";
}

function choosesKernel(step: Step) {
    return isAtLeast(step.node.agentVersion ?? undefined, KERNEL_CHOICE_AGENT);
}

/** A failure only leaves DNS as it was; the minute's publish corrects it. */
async function publishEntrances(computeId: string) {
    await entranceService
        .publish(computeId)
        .catch((error) => console.warn("[SystemUpdates] Entrances not published", error));
}

/** A kernel that did not boot is skipped on its Server from then on (`unbootableKernel`). */
async function failureOf(nodeId: string, result: OperationResult) {
    if (!result.unbooted) return result.error || "The update failed.";
    const { kernel, running } = result.unbooted;
    await dataAccess.client.computeNode.update({ where: { id: nodeId }, data: { unbootableKernel: kernel } });
    return unbootableKernelNote(kernel, running);
}

/** Only while that kernel is still the one a restart would boot: a newer one takes its place. */
function kernelNote(
    node: { name: string; unbootableKernel: string | null; securityReport: { facts: unknown } | null },
    failed: ReadonlySet<string>,
) {
    const report = parseReport(node.securityReport?.facts);
    const kernel = node.unbootableKernel;
    if (!kernel || !report || bootTarget(report.kernel, failed) !== kernel) return [];
    return [`${unbootableKernelNote(kernel, report.kernel.running, node.name)} Restart it to try ${kernel} again.`];
}

/**
 * The Agent that starts after the boot reports whether the Server came back on the kernel it was to boot
 * (`agent/internal/reboot`); a failure fails the step when it arrives.
 */
async function restartReported(step: Step) {
    const item = await dataAccess.client.agentWork.findFirst({
        where: { serverId: step.nodeId, kind: "reboot", source: { startsWith: `${step.id}:RESTART` } },
        orderBy: { createdAt: "desc" },
        select: { state: true },
    });
    return item?.state === "SUCCEEDED";
}

async function appsWaiting(step: Step): Promise<string | undefined> {
    const holds = await dataAccess.client.replica.count({ where: { serverId: step.nodeId, desiredState: "RUN" } });
    if (holds === 0) return undefined;
    const { revision } = await workloadDesiredService.desiredFor(step.nodeId);
    if (step.node.eventCursor?.workloadsRevision === revision) return undefined;
    return "It has not started its Apps again yet.";
}

/**
 * Every step is created waiting, so a waiting step's time starts when the step before it finished: a long install must
 * not use up the restart's wait.
 */
async function phaseStart(runId: string, step: Step) {
    if (step.state !== "PENDING") return step.phaseStartedAt;
    const previous = await dataAccess.client.systemUpdateStep.findFirst({
        where: { runId, finishedAt: { not: null } },
        orderBy: { finishedAt: "desc" },
        select: { finishedAt: true },
    });
    const finishedAt = previous?.finishedAt;
    return finishedAt && finishedAt > step.phaseStartedAt ? finishedAt : step.phaseStartedAt;
}

function phaseTimeout(state: string, waiting?: string) {
    const minutes = PHASE_LIMITS_MS[state] / 60_000;
    const timeout = {
        PENDING: `The Server was not ready to start within ${minutes} minutes.`,
        RUNNING: `The Server did not finish within ${minutes} minutes.`,
        RESTARTING: `The Server did not come back within ${minutes} minutes.`,
        CHECKING: `Fastploy's check on the restarted Server did not finish within ${minutes} minutes.`,
        COMMITTING: `The Server did not make its new kernel the default within ${minutes} minutes.`,
        SETTLING: `The Server did not start its Apps again within ${minutes} minutes.`,
    }[state] as string;
    return waiting ? `${timeout} ${waiting}` : timeout;
}

function updateStep(id: string, data: Prisma.SystemUpdateStepUpdateInput) {
    return dataAccess.client.systemUpdateStep.update({ where: { id }, data });
}

function finishRun(id: string, state: "COMPLETED" | "FAILED", lastError: string | null) {
    return dataAccess.client.systemUpdateRun.update({
        where: { id },
        data: { state, lastError, finishedAt: new Date() },
    });
}

function isUniqueViolation(error: unknown) {
    return error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2002";
}

const systemUpdateService = new SystemUpdateService();
export default systemUpdateService;

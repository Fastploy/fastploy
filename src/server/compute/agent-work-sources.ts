import { createHash } from "node:crypto";
import type * as z from "zod";
import type { AgentWorkKind } from "@/shared/agent-protocol/v1";
import { type AgentNetConfig, netConfigZodModel } from "@/shared/agent-protocol/v1/net";
import { storageCredentialsZodModel } from "@/shared/agent-protocol/v1/storage";
import type { cleanupZodModel, securityDesiredZodModel, updateZodModel } from "@/shared/agent-protocol/v1/work";
import dataAccess from "../adapters/db.client";
import { isUpgradeTask } from "../apps/postgres-upgrade.utils";
import { isBackupTask } from "../backups/backup-task.utils";
import volumeWorkService from "../backups/volume-work.service";
import buildQueueService from "../builds/build-queue.service";
import appJobRunService from "../jobs/app-job-run.service";
import platformArtifactService from "../platform/platform-artifact.service";
import controlPlaneRestoreService from "../runtime/control-plane-restore.service";
import netConfigService from "../runtime/net-config.service";
import proxyConfigService from "../runtime/proxy-config.service";
import taskService from "../runtime/task.service";
import workloadDesiredService from "../runtime/workload-desired.service";
import { isEmptyWorkloads } from "../runtime/workload-plan.utils";
import { backupTaskSignal } from "../signals/backup-task.signal";
import computeCredentialsService from "./compute-credentials.service";
import computeDecommissionService, {
    CleanupTaskMovedOnError,
    MAX_CLEANUP_ATTEMPTS,
} from "./compute-decommission.service";
import computeRegistryService from "./compute-registry.service";
import maintenanceService from "./maintenance.service";
import securityPolicyService from "./security-policy.service";
import serverAccessService, { KEY_REMOVAL_WAIT_MS } from "./server-access.service";
import serverAgentUpdateService from "./server-agent-update.service";
import serverBundleService from "./server-bundle.service";
import serverMeshService from "./server-mesh.service";
import serverTerminalService, { TERMINAL_CONNECT_MS } from "./server-terminal.service";
import systemUpdateService from "./system-update.service";

/** What each part of Fastploy wants a Server to do, as work items, and what each result means to it. */

const HOUR_MS = 3_600_000;
/** A desired-state document waits for a Server however long it is away, until a newer revision replaces it. */
const DOCUMENT_DEADLINE_MS = 7 * 24 * HOUR_MS;
/** A report asked for is still worth sending a day later; the Agent sends its own every 6 hours anyway. */
const REPORT_DEADLINE_MS = 24 * HOUR_MS;
/** A system update step the Server has not started in 6 hours is past its window; its run fails it. */
const OPERATION_DEADLINE_MS = 6 * HOUR_MS;
const CLEANUP_DEADLINE_MS = 24 * HOUR_MS;
/** An Agent update the Server has not started within 6 hours is past its maintenance window, as a system update is. */
const UPDATE_DEADLINE_MS = 6 * HOUR_MS;
/** A runtime check the restarted Server has not answered within its CHECKING phase fails that phase anyway. */
const RUNTIME_CHECK_DEADLINE_MS = 10 * 60_000;

export type WorkServer = {
    id: string;
    computeId: string;
    name: string;
    capabilities: string[];
    securityAppliedRevision: string | null;
    meshAppliedRevision: string | null;
    proxyAppliedRevision: string | null;
    storageAppliedRevision: string | null;
    workloadsAppliedRevision: string | null;
    netAppliedRevision: string | null;
    sealingPublicKey: string | null;
    roles: string[];
    entranceAddress: string | null;
    entranceLeftAt: Date | null;
    securityCheckRequestedAt: Date | null;
    securityReport: { collectedAt: Date } | null;
    bundleVersion: string | null;
    bundleSha256: string | null;
};

export type WorkCandidate = {
    kind: AgentWorkKind;
    source: string;
    revision: string | null;
    payload: unknown;
    deadline: Date;
};

type MadeWork = { kind: string; source: string; revision: string | null; payload: unknown };

/** `refused` is a refusal the control plane made without sending the item, such as a capability the Agent lacks. */
export type WorkOutcome = {
    state: "SUCCEEDED" | "FAILED" | "RESTARTING" | "ROLLED_BACK";
    output: string | null;
    error: string | null;
    data: unknown;
    refused?: true;
};

export type PendingContext = {
    now: Date;
    unfinished: { kind: string; state: string; source: string; sentAt: Date | null }[];
    capable: (kind: AgentWorkKind) => boolean;
};

type WorkSource = {
    kinds: readonly AgentWorkKind[];
    pending(server: WorkServer, context: PendingContext): Promise<WorkCandidate[]>;
    /** Items made before that still wait for a result: kept from retirement, never made again. */
    kept?(server: WorkServer): Promise<{ kind: AgentWorkKind; source: string }[]>;
    record(server: WorkServer, item: MadeWork, outcome: WorkOutcome): Promise<void>;
    running?(server: WorkServer, item: MadeWork, data: unknown): Promise<void>;
};

export const FINAL_STATES = ["SUCCEEDED", "FAILED", "ROLLED_BACK"];
const isFinal = (outcome: WorkOutcome) => outcome.state !== "RESTARTING";
export const baseOf = (source: string) => source.replace(/#\d+$/, "");
const failure = (outcome: WorkOutcome, otherwise: string) => outcome.error || otherwise;

/** Nothing for a result still to come, and for a refusal, which is logged with what the Server did. */
function appliedRevision(server: WorkServer, item: MadeWork, outcome: WorkOutcome, refused: string) {
    if (!isFinal(outcome) || !item.revision) return undefined;
    if (outcome.state === "SUCCEEDED") return item.revision;
    console.warn(`[Agent work] Server ${server.name} ${refused}: ${failure(outcome, "unknown")}`);
    return undefined;
}

type DesiredPayload = z.infer<typeof securityDesiredZodModel>;

const securityDesired: WorkSource = {
    kinds: ["security.desired"],
    async pending(server, { now }) {
        const desired = await securityPolicyService.desiredStateFor(server.id);
        if (!desired || server.securityAppliedRevision === desired.revision) return [];
        const { revision, lockdown, trustedInterfaces, rules, automaticUpdates, blocking } = desired;
        const blocks = blocking.addresses.length > 0 || blocking.countries.length > 0;
        const payload: DesiredPayload = {
            lockdown,
            trustedInterfaces,
            rules,
            automaticUpdates,
            blocking: blocks ? blocking : null,
        };
        return [
            {
                kind: "security.desired",
                source: revision,
                revision,
                payload,
                deadline: new Date(now.getTime() + DOCUMENT_DEADLINE_MS),
            },
        ];
    },
    async record(server, item, outcome) {
        if (!isFinal(outcome) || !item.revision) return;
        const desired = await securityPolicyService.desiredStateFor(server.id);
        if (desired?.revision !== item.revision) {
            // The state moved on: the Server holds this revision, not the current one, so the current one goes out
            // again, even when the state went back to a revision the Server had before.
            if (outcome.state === "SUCCEEDED")
                await securityPolicyService.recordResultFor(server.id, { revision: item.revision });
            return;
        }
        const data = outcome.data as { sshPasswordKept?: boolean } | null;
        await securityPolicyService.recordResultFor(server.id, {
            revision: item.revision,
            error: outcome.state === "SUCCEEDED" ? undefined : failure(outcome, "The lockdown could not be applied."),
            sshPasswordKept: data?.sshPasswordKept,
        });
    },
};

const securityReport: WorkSource = {
    kinds: ["security.report"],
    async pending(server) {
        const requested = server.securityCheckRequestedAt;
        // A report collected before the request may arrive after it, and says nothing of what changed in between.
        if (!requested || (server.securityReport && server.securityReport.collectedAt >= requested)) return [];
        return [
            {
                kind: "security.report",
                source: requested.toISOString(),
                revision: null,
                payload: {},
                deadline: new Date(requested.getTime() + REPORT_DEADLINE_MS),
            },
        ];
    },
    async record(server, _item, outcome) {
        // The report arrives on its own; a failure leaves the last one standing.
        if (outcome.state === "FAILED") {
            console.warn(`[Agent work] Server ${server.name} sent no security report: ${outcome.error}`);
        }
    },
};

/** A restart that came back on another kernel than the one it named: that kernel did not boot. */
function unbooted(item: MadeWork, outcome: WorkOutcome) {
    const named = (item.payload as { kernel?: string | null } | null)?.kernel;
    const running = (outcome.data as { kernel?: string } | null)?.kernel;
    if (item.kind !== "reboot" || outcome.state !== "FAILED" || !named || !running || named === running) return {};
    return { unbooted: { kernel: named, running } };
}

/**
 * Each phase of a step is its own item. A restart's item is kept while the Server is away: the Agent that comes back
 * reports how the restart went.
 */
const systemUpdate: WorkSource = {
    kinds: ["security.operation", "reboot"],
    async pending(server, { now }) {
        const operation = await systemUpdateService.operationFor(server.id);
        if (!operation) return [];
        const deadline = new Date(now.getTime() + OPERATION_DEADLINE_MS);
        const source = `${operation.id}:${operation.action}`;
        if (operation.action === "RESTART") {
            const { kernel, fallbackKernel } = operation as { kernel?: string; fallbackKernel?: string };
            const payload = { kernel: kernel ?? null, fallbackKernel: fallbackKernel ?? null };
            return [{ kind: "reboot", source, revision: null, payload, deadline }];
        }
        const kernel = "kernel" in operation ? (operation.kernel ?? null) : null;
        return [
            {
                kind: "security.operation",
                source,
                revision: null,
                payload: { action: operation.action, kernel },
                deadline,
            },
        ];
    },
    async kept(server) {
        const restarting = await systemUpdateService.restartingFor(server.id);
        return restarting ? [{ kind: "reboot", source: `${restarting.id}:${restarting.action}` }] : [];
    },
    async record(server, item, outcome) {
        // A late result must not move a later phase on.
        const current =
            (await systemUpdateService.operationFor(server.id)) ?? (await systemUpdateService.restartingFor(server.id));
        if (!current || `${current.id}:${current.action}` !== baseOf(item.source)) return;
        const state = outcome.state === "ROLLED_BACK" ? "FAILED" : outcome.state;
        await systemUpdateService.recordOperationFor(server.id, {
            id: current.id,
            state,
            output: outcome.output ?? undefined,
            error: state === "FAILED" ? failure(outcome, "The update failed.") : undefined,
            ...unbooted(item, outcome),
        });
    },
};

const keyRemoval: WorkSource = {
    kinds: ["security.keyRemoval"],
    async pending(server, { now }) {
        const removal = await serverAccessService.pendingFor(server.id);
        if (!removal) return [];
        return [
            {
                kind: "security.keyRemoval",
                source: removal.id,
                revision: null,
                payload: { account: removal.account, fingerprint: removal.fingerprint },
                deadline: new Date(now.getTime() + KEY_REMOVAL_WAIT_MS),
            },
        ];
    },
    async record(server, item, outcome) {
        if (!isFinal(outcome)) return;
        const data = outcome.data as { removed?: number } | null;
        await serverAccessService.recordRemovalFor(server, {
            id: item.source,
            state: outcome.state === "SUCCEEDED" ? "SUCCEEDED" : "FAILED",
            removed: data?.removed ?? 0,
            error: outcome.state === "SUCCEEDED" ? undefined : failure(outcome, "The key could not be removed."),
        });
    },
};

/** The Agent accepts its stream on agent:80/v1/terminal/{sessionId}. */
const terminal: WorkSource = {
    kinds: ["terminal.open"],
    async pending(server, { now }) {
        const session = await serverTerminalService.pendingFor(server.id);
        if (!session) return [];
        return [
            {
                kind: "terminal.open",
                source: session.id,
                revision: null,
                payload: { sessionId: session.id },
                deadline: new Date(now.getTime() + TERMINAL_CONNECT_MS),
            },
        ];
    },
    async record(_server, item, outcome) {
        if (outcome.state === "FAILED") {
            await serverTerminalService.refuse(
                item.source,
                failure(outcome, "The Server could not open the terminal."),
            );
        }
    },
};

type CleanupPayload = z.infer<typeof cleanupZodModel>;

/**
 * At most one item at a time. One that ended counts no more, though its result is still being recorded: that is what
 * moves the task to its next step. A Server whose Agent cannot clean up is refused before its task is leased.
 * A draining Server keeps its software until its Apps left it, so its task makes no item yet.
 */
const cleanup: WorkSource = {
    kinds: ["cleanup"],
    async pending(server, { now, unfinished, capable }) {
        if (unfinished.some(({ kind, state }) => kind === "cleanup" && !FINAL_STATES.includes(state))) return [];
        const task = await computeDecommissionService.taskFor(server.id);
        const runnable =
            task &&
            task.mode !== "DRAIN" &&
            ["PENDING", "FAILED"].includes(task.status) &&
            task.attempts < MAX_CLEANUP_ATTEMPTS;
        if (!runnable) return [];
        const candidate = (payload: CleanupPayload): WorkCandidate[] => [
            {
                kind: "cleanup",
                // A retry or a later attempt changes the task, and makes a new item.
                source: `${task.id}:${task.updatedAt.toISOString()}`,
                revision: null,
                payload,
                deadline: new Date(now.getTime() + CLEANUP_DEADLINE_MS),
            },
        ];
        if (!capable("cleanup"))
            return candidate({ mode: task.mode as CleanupPayload["mode"], eraseData: task.eraseData });
        const leased = await computeDecommissionService.leaseTaskFor(server);
        return leased ? candidate({ mode: leased.mode as CleanupPayload["mode"], eraseData: leased.eraseData }) : [];
    },
    async record(server, item, outcome) {
        if (!isFinal(outcome)) return;
        const [taskId = ""] = item.source.split(":");
        if (outcome.refused) {
            await computeDecommissionService.refuseTask(server, taskId, failure(outcome, "Cleanup was refused."));
            return;
        }
        const { mode } = item.payload as CleanupPayload;
        const phase = outcome.state !== "SUCCEEDED" ? "FAILED" : mode === "UNINSTALL" ? "UNINSTALLED" : "FINALIZED";
        try {
            await computeDecommissionService.completeTaskFor(server, taskId, phase, outcome.error ?? undefined);
        } catch (error) {
            // Someone retried or gave up on the cleanup meanwhile: the result is for a lease the task has left.
            if (!(error instanceof CleanupTaskMovedOnError)) throw error;
            console.warn(`[Agent work] Server ${server.name}'s cleanup result arrived after its task moved on.`);
        }
    },
};

type UpdatePayload = z.infer<typeof updateZodModel>;

/**
 * The Agent checks the signed release before it downloads anything. The item ends when the new Agent confirmed, or the
 * previous one runs again.
 */
const agentUpdate: WorkSource = {
    kinds: ["update"],
    async pending(server, { now }) {
        const task = await serverAgentUpdateService.pendingFor(server.id);
        if (!task) return [];
        const signed = await platformArtifactService.readSignedRelease(task.platformVersion);
        const payload: UpdatePayload = {
            // Sent all the same: the Agent refuses it.
            release: signed.release,
            releaseSignature: signed.releaseSignature ?? "",
            version: task.version,
            sha256: task.sha256,
            size: task.size,
        };
        return [
            {
                kind: "update",
                source: task.id,
                revision: null,
                payload,
                deadline: new Date(now.getTime() + UPDATE_DEADLINE_MS),
            },
        ];
    },
    async record(server, item, outcome) {
        const { state } = outcome;
        if (state === "RESTARTING") return;
        const error = state === "SUCCEEDED" ? null : failure(outcome, "The Agent update failed.");
        await serverAgentUpdateService.record(server.id, baseOf(item.source), state, error);
    },
};

/** Told by its SHA-256, since one version may be issued again by a later release with a later expiry. */
const bundleApply: WorkSource = {
    kinds: ["bundle.apply"],
    async pending(server, { now }) {
        const desired = await serverBundleService.desired();
        if (!desired || server.bundleSha256 === desired.sha256) return [];
        // A newer runtime reaches a running Server only in its drained step of a Fastploy OS update.
        if (!(await maintenanceService.installsBundle(server, desired.version))) return [];
        const payload = await serverBundleService.payload();
        if (!payload) return [];
        return [
            {
                kind: "bundle.apply",
                source: desired.sha256,
                revision: payload.version,
                payload,
                deadline: new Date(now.getTime() + DOCUMENT_DEADLINE_MS),
            },
        ];
    },
    async record(server, item, outcome) {
        if (outcome.state !== "SUCCEEDED" || !item.revision) return;
        await serverBundleService.recordInstalled(server.id, item.revision, baseOf(item.source));
    },
};

/** Each phase of the step is its own item, which the step reads. */
const proxyUpgrade: WorkSource = {
    kinds: ["proxy.upgrade"],
    async pending(server, { now }) {
        const upgrade = await maintenanceService.proxyUpgradeFor(server.id);
        if (!upgrade) return [];
        return [
            {
                kind: "proxy.upgrade",
                source: upgrade.source,
                revision: null,
                payload: { version: upgrade.version },
                deadline: new Date(now.getTime() + UPDATE_DEADLINE_MS),
            },
        ];
    },
    async record(server, _item, outcome) {
        if (outcome.state === "FAILED" || outcome.state === "ROLLED_BACK") {
            console.warn(`[Agent work] Server ${server.name}'s proxy did not upgrade: ${failure(outcome, "unknown")}`);
        }
    },
};

/**
 * Fastploy's containerd answers and a container drops to an unprivileged user, as every database image does when it
 * starts.
 */
const runtimeCheck: WorkSource = {
    kinds: ["runtime.check"],
    async pending(server, { now, capable }) {
        if (!capable("runtime.check")) return [];
        const check = await systemUpdateService.runtimeCheckFor(server.id);
        if (!check) return [];
        return [
            {
                kind: "runtime.check",
                source: check.source,
                revision: null,
                payload: {},
                deadline: new Date(now.getTime() + RUNTIME_CHECK_DEADLINE_MS),
            },
        ];
    },
    async record(server, item, outcome) {
        if (!isFinal(outcome)) return;
        const error = outcome.state === "SUCCEEDED" ? null : failure(outcome, "The runtime check failed.");
        await systemUpdateService.recordRuntimeCheck(server.id, baseOf(item.source), error);
    },
};

/** A result tells the planner which trials held, so it advances the Compute's pairs. */
const meshConfig: WorkSource = {
    kinds: ["mesh.config"],
    async pending(server, { now, capable }) {
        if (!capable("mesh.config")) return [];
        const desired = await serverMeshService.desiredFor(server.id, now);
        if (!desired || server.meshAppliedRevision === desired.revision) return [];
        return [
            {
                kind: "mesh.config",
                source: desired.revision,
                revision: desired.revision,
                payload: desired.payload,
                deadline: new Date(now.getTime() + DOCUMENT_DEADLINE_MS),
            },
        ];
    },
    async record(server, item, outcome) {
        if (!isFinal(outcome)) return;
        if (outcome.state !== "SUCCEEDED") {
            console.warn(`[Agent work] Server ${server.name} did not apply its mesh: ${failure(outcome, "unknown")}`);
        }
        await serverMeshService.recordApplied(server.id, item.revision, outcome.state === "SUCCEEDED");
    },
};

const documentWork = (kind: AgentWorkKind, revision: string, payload: unknown, now: Date) => ({
    kind,
    source: revision,
    revision,
    payload,
    deadline: new Date(now.getTime() + DOCUMENT_DEADLINE_MS),
});

const proxyConfig: WorkSource = {
    kinds: ["proxy.config"],
    async pending(server, { now, capable }) {
        if (!capable("proxy.config")) return [];
        const desired = await proxyConfigService.desiredFor(server, now);
        if (!desired || server.proxyAppliedRevision === desired.revision) return [];
        return [documentWork("proxy.config", desired.revision, desired.payload, now)];
    },
    async record(server, item, outcome) {
        const revision = appliedRevision(server, item, outcome, "did not apply its proxy");
        if (!revision) return;
        const { certificates } = item.payload as { certificates: { chain: string }[] };
        await proxyConfigService.recordApplied(
            server.id,
            revision,
            certificates.map(({ chain }) => createHash("sha256").update(chain).digest("hex")),
        );
    },
};

/** None while the Compute is held after a restore of the control plane. */
const workloadsDesired: WorkSource = {
    kinds: ["workloads.desired"],
    async pending(server, { now, capable }) {
        if (!capable("workloads.desired") || (await controlPlaneRestoreService.held(server.computeId))) return [];
        const desired = await workloadDesiredService.desiredFor(server.id);
        if (server.workloadsAppliedRevision === desired.revision) return [];
        if (!server.workloadsAppliedRevision && isEmptyWorkloads(desired.document)) return [];
        return [documentWork("workloads.desired", desired.revision, desired.document, now)];
    },
    async record(server, item, outcome) {
        const revision = appliedRevision(server, item, outcome, "did not apply its workloads");
        if (revision) await workloadDesiredService.recordApplied(server.id, revision);
    },
};

/** A private address, a takeover set (another Server with the Apps role) or a moved workload. */
const netConfigMatters = ({ addresses, servers, moved }: AgentNetConfig) =>
    addresses.length > 0 || servers.length > 1 || moved.length > 0;

/** None while the Compute is held after a restore: its moved workloads are not known yet. */
const netConfig: WorkSource = {
    kinds: ["net.config"],
    async pending(server, { now, capable }) {
        if (!capable("net.config") || (await controlPlaneRestoreService.held(server.computeId))) return [];
        const desired = await netConfigService.desiredFor(server.computeId);
        if (server.netAppliedRevision === desired.revision) return [];
        if (!server.netAppliedRevision && !netConfigMatters(desired.document)) return [];
        return [documentWork("net.config", desired.revision, desired.document, now)];
    },
    async record(server, item, outcome) {
        const revision = appliedRevision(server, item, outcome, "did not apply its network");
        if (revision)
            await netConfigService.recordApplied(server.id, revision, netConfigZodModel.safeParse(item.payload).data);
    },
};

/** A volume operation the Agent has not started within a day is made again when it is still wanted. */
const VOLUME_DEADLINE_MS = 24 * HOUR_MS;

/** None while the Compute is held after a restore of the control plane. */
const volumeImages: WorkSource = {
    kinds: [
        "volume.create",
        "volume.resize",
        "volume.delete",
        "volume.quarantine",
        "volume.clone",
        "volume.snapshot",
        "volume.snapshotDelete",
        "volumes.copy",
        "volume.return",
    ],
    async pending(server, { now }) {
        // After a restore of the control plane its Volume rows may be older than the Server's images: no image is
        // deleted or quarantined until the Server reported what it holds.
        if (await controlPlaneRestoreService.held(server.computeId)) return [];
        const work = await volumeWorkService.workFor(server.id);
        const deadline = new Date(now.getTime() + VOLUME_DEADLINE_MS);
        return work.map(({ kind, source, payload }) => ({
            kind,
            source,
            revision: null,
            payload: kind === "volume.create" ? { ...payload, owner: null, extentSizeHintBytes: null } : payload,
            deadline,
        }));
    },
    async record(server, item, outcome) {
        if (!isFinal(outcome)) return;
        await volumeWorkService.recordResult(server.id, item, outcome);
    },
};

const storageCredentials: WorkSource = {
    kinds: ["storage.credentials"],
    async pending(server, { now, capable }) {
        if (!capable("storage.credentials")) return [];
        const desired = await computeCredentialsService.desiredFor(server);
        if (!desired || server.storageAppliedRevision === desired.revision) return [];
        if (!server.storageAppliedRevision && desired.document.credentials.length === 0) return [];
        return [documentWork("storage.credentials", desired.revision, desired.document, now)];
    },
    async record(server, item, outcome) {
        const revision = appliedRevision(server, item, outcome, "refused its storage credentials");
        if (!revision) return;
        const { credentials } = storageCredentialsZodModel.parse(item.payload);
        await computeCredentialsService.recordApplied(server.id, revision, credentials);
    },
};

async function endTask(taskId: string, end: WorkOutcome) {
    const task = await taskService.recordEnd(taskId, end);
    if (!task) return;
    await appJobRunService.recordEnd(task, end.output);
    if (isBackupTask(task.source) || isUpgradeTask(task.source)) await backupTaskSignal.publish({ taskId: task.id });
}

const NEVER_STARTED: WorkOutcome = {
    state: "FAILED",
    error: "The task was cancelled before it started.",
    output: null,
    data: { address: null, exitCode: null, oomKilled: false, timedOut: false, cancelled: true, fenced: false },
};

const taskRun: WorkSource = {
    kinds: ["task.run"],
    /** A cancelled task its Server was never sent ends here, so a Server that was away never starts it. */
    async pending(server, { now, unfinished }) {
        const { runs } = await taskService.workFor(server.id, now);
        const sent = new Set(
            unfinished.filter(({ kind, sentAt }) => kind === "task.run" && sentAt).map(({ source }) => baseOf(source)),
        );
        const unsent = runs.filter(({ source, cancelled }) => cancelled && !sent.has(source));
        for (const { source } of unsent) await endTask(source, NEVER_STARTED);
        const wanted = runs.filter((run) => !unsent.includes(run));
        return wanted.map(({ source, payload, deadline }) => ({
            kind: "task.run" as const,
            source,
            revision: null,
            payload,
            deadline,
        }));
    },
    async running(_server, item, data) {
        await taskService.recordStarted(baseOf(item.source), data);
    },
    async record(_server, item, outcome) {
        if (!isFinal(outcome)) return;
        await endTask(baseOf(item.source), outcome);
    },
};

const taskCancel: WorkSource = {
    kinds: ["task.cancel"],
    async pending(server, { now }) {
        const { cancels } = await taskService.workFor(server.id, now);
        const scheduled = await appJobRunService.cancelsFor(server.id, now);
        return [...cancels, ...scheduled].map(({ source, payload, deadline }) => ({
            kind: "task.cancel" as const,
            source,
            revision: null,
            payload,
            deadline,
        }));
    },
    async record(server, item, outcome) {
        if (outcome.state === "FAILED")
            console.warn(
                `[Agent work] Server ${server.name} did not cancel task ${item.source}: ${failure(outcome, "unknown")}`,
            );
    },
};

/** A collection the Agent has not started within this is failed, which asks for none until the next hourly cleanup. */
const COLLECTION_DEADLINE_MS = 30 * 60_000;
/**
 * Collecting walks every blob of the image storage, minutes in a bucket such as R2. The Agent kills it at this limit; a
 * killed collection only leaves layers for the next one.
 */
const COLLECTION_TIMEOUT_SECONDS = 8 * 60;

/** Made once no build or copy runs on the Compute: collecting deletes the layers either uploads while it marks. */
const registryCollection: WorkSource = {
    kinds: ["registry.gc"],
    async pending(server, { now, capable }) {
        if (!capable("registry.gc")) return [];
        const compute = await dataAccess.client.compute.findUniqueOrThrow({
            where: { id: server.computeId },
            select: { registryCollectRequestedAt: true },
        });
        const requested = compute.registryCollectRequestedAt;
        if (!requested || (await computeRegistryService.server(server.computeId))?.id !== server.id) return [];
        if (await computeRegistryService.building(server.computeId)) return [];
        if (await computeRegistryService.copying(server.computeId)) return [];
        return [
            {
                kind: "registry.gc",
                source: `gc:${requested.toISOString()}`,
                revision: null,
                payload: { timeoutSeconds: COLLECTION_TIMEOUT_SECONDS },
                deadline: new Date(now.getTime() + COLLECTION_DEADLINE_MS),
            },
        ];
    },
    async record(server, _item, outcome) {
        if (!isFinal(outcome)) return;
        if (outcome.state !== "SUCCEEDED")
            console.warn(
                `[Agent work] Server ${server.name} did not collect the registry: ${failure(outcome, "unknown")}`,
            );
        await computeRegistryService.collected(server.computeId);
    },
};

/** A probe round's nonces wait this long for the Agent to take them; past it the round goes unanswered. */
const PROBE_ANNOUNCE_MS = 2 * 60_000;

/** Its nonces are told to the Agent before they are sent, so it reports only those. */
const meshProbe: WorkSource = {
    kinds: ["mesh.probe"],
    async pending(server, { capable }) {
        if (!capable("mesh.probe")) return [];
        const node = await dataAccess.client.computeNode.findUnique({
            where: { id: server.id },
            select: { reachabilityRoundAt: true },
        });
        const round = node?.reachabilityRoundAt;
        if (!round) return [];
        const probes = await dataAccess.client.serverReachabilityProbe.findMany({
            where: { serverId: server.id, sentAt: round },
            select: { nonce: true },
            orderBy: { nonce: "asc" },
        });
        if (probes.length === 0) return [];
        return [
            {
                kind: "mesh.probe",
                source: `round:${round.toISOString()}`,
                revision: null,
                payload: { nonces: probes.map(({ nonce }) => nonce) },
                deadline: new Date(round.getTime() + PROBE_ANNOUNCE_MS),
            },
        ];
    },
    async record() {
        // The answer arrives in the mesh report; the probe reads the item's state before it sends.
    },
};

const buildRun: WorkSource = {
    kinds: ["build.run"],
    async pending(server, { now }) {
        const { runs } = await buildQueueService.workFor(server.id, now);
        return runs.map(({ source, payload, deadline }) => ({
            kind: "build.run" as const,
            source,
            revision: null,
            payload,
            deadline,
        }));
    },
    async running(server, item) {
        await buildQueueService.recordStarted(item.source, server.id);
    },
    async record(server, item, outcome) {
        if (!isFinal(outcome)) return;
        await buildQueueService.recordEnd(item.source, server.id, outcome);
    },
};

const buildCancel: WorkSource = {
    kinds: ["build.cancel"],
    async pending(server, { now }) {
        const { cancels } = await buildQueueService.workFor(server.id, now);
        return cancels.map(({ source, payload, deadline }) => ({
            kind: "build.cancel" as const,
            source,
            revision: null,
            payload,
            deadline,
        }));
    },
    async record(server, _item, outcome) {
        if (outcome.state === "FAILED")
            console.warn(`[Agent work] Server ${server.name} could not cancel a build: ${outcome.error}`);
    },
};

/** In the order a Server's work is made. */
export const AGENT_WORK_SOURCES: readonly WorkSource[] = [
    securityDesired,
    meshConfig,
    meshProbe,
    proxyConfig,
    workloadsDesired,
    netConfig,
    storageCredentials,
    registryCollection,
    securityReport,
    systemUpdate,
    keyRemoval,
    terminal,
    cleanup,
    agentUpdate,
    bundleApply,
    proxyUpgrade,
    runtimeCheck,
    volumeImages,
    taskRun,
    taskCancel,
    buildRun,
    buildCancel,
];

export function sourceOf(kind: string): WorkSource | undefined {
    return AGENT_WORK_SOURCES.find((source) => source.kinds.includes(kind as AgentWorkKind));
}

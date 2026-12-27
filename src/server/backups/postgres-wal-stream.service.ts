import type { BackupPolicy } from "@prisma/client";
import { WAL_UPLOAD_SECONDS, walUploadModel } from "@/shared/model/backup-policy-edit.model";
import { backupRunSpecModel } from "@/shared/model/backup-run-spec.model";
import { ServiceException } from "@/shared/model/service.exception.model";
import { mapConcurrent } from "@/shared/utils/concurrency.utils";
import dataAccess from "../adapters/db.client";
import appService from "../apps/app.service";
import { AppTemplateUtils } from "../apps/app-template.utils";
import postgresExecService from "../apps/postgres-exec.service";
import computeCredentialsService from "../compute/compute-credentials.service";
import appDeploymentService from "../deployments/app-deployment.service";
import netConfigService from "../runtime/net-config.service";
import sealedArtifactService from "../runtime/sealed-artifact.service";
import workloadDesiredService from "../runtime/workload-desired.service";
import { newReplicaId } from "../runtime/workload-plan.utils";
import { CryptoUtils } from "../utils/crypto.utils";
import { KeyedQueue } from "../utils/keyed-queue.utils";
import { eachApart, runSteps } from "../utils/pass.utils";
import backupExecutionService from "./backup-execution.service";
import backupPolicyUtils from "./backup-policy.utils";
import { backupRunnerDatabase } from "./backup-runner-input.utils";
import {
    WAL_CREDENTIAL_FILE,
    walSlotName,
    walStreamBundle,
    walStreamConfigHash,
    walStreamSpec,
} from "./postgres-wal-stream.utils";

/**
 * A stream left on a Server the database moved away from keeps uploading its spool this long, beside the new one on
 * the database's Server, then stops.
 */
export const WAL_STREAM_HANDOVER_MS = 10 * 60_000;
const GENERATION_BASE_RETRY_MS = 60 * 60_000;
const SLOT_DROP_CONCURRENCY = 4;
/** How long a stopped stream may take to let go of its slot. */
const SLOT_RELEASE_MS = 5_000;
/** A policy's slots: its WAL stream's, and the one a base Backup holds while it runs (`backupRunnerPhysicalPlan`). */
const OWN_SLOT = /^fp_(wal|base)_([0-9a-f]{8})([0-9a-f]{4})([0-9a-f]{4})([0-9a-f]{4})([0-9a-f]{12})$/;
/**
 * Its slot was lost once the WAL it kept passed `max_slot_wal_keep_size`, and the archive cannot be replayed past it.
 */
const WAL_GAP = '"errorCode":"WAL_GAP"';

const turns = new KeyedQueue("fastploy:wal-stream");

const BACKUP = { role: "BACKUP" } as const;
type StreamPolicy = Pick<
    BackupPolicy,
    | "id"
    | "organizationId"
    | "computeId"
    | "environmentId"
    | "appId"
    | "kind"
    | "enabled"
    | "deletedAt"
    | "databaseVersion"
    | "encryptedRecoveryKey"
    | "walUpload"
    | "walGeneration"
    | "walGenerationAt"
>;
const POLICY_SELECT = {
    id: true,
    organizationId: true,
    computeId: true,
    environmentId: true,
    appId: true,
    kind: true,
    enabled: true,
    deletedAt: true,
    databaseVersion: true,
    encryptedRecoveryKey: true,
    walUpload: true,
    walGeneration: true,
    walGenerationAt: true,
} as const;

/**
 * The Agent writes the policy's WAL credential beside the spec and rewrites it on rotation, so a rotation never
 * restarts the stream; without a usable credential, the WAL waits in the spool. A new spec starts a new stream, which
 * takes over the spool and the slot.
 */
class PostgresWalStreamService {
    async reconcile(policyId: string): Promise<void> {
        // Read in the policy's turn, so a schedule that goes meanwhile never gets its stream back.
        const placed = await turns.run(policyId, async () => {
            const policy = await dataAccess.client.backupPolicy.findUnique({
                where: { id: policyId },
                select: POLICY_SELECT,
            });
            if (!policy || !streams(policy)) return undefined;
            const serverId = await databaseServer(policy.appId, policy.walGenerationAt);
            const touched = serverId
                ? await this.place(policy, policy.appId, serverId)
                : await this.stopStale(policy, policy.appId);
            return { policy, touched };
        });
        if (!placed) {
            await this.remove(policyId);
            return;
        }
        const { policy, touched } = placed;
        await this.publish(touched, policy.environmentId);
        // Until then its WAL waits in its spool, and the stream it replaced cannot upload what it holds.
        if (touched.length > 0)
            await computeCredentialsService
                .deliver(policy.computeId)
                .then((failed) => {
                    if (failed.length) console.warn("[WalStream] WAL credentials not minted yet", policyId, failed);
                })
                .catch((error: unknown) =>
                    console.warn(
                        "[WalStream] WAL credentials not delivered; the hourly rotation does.",
                        policyId,
                        error,
                    ),
                );
    }

    async remove(policyId: string): Promise<void> {
        const removed = await turns.run(policyId, async () => {
            const rows = await dataAccess.client.replica.findMany({
                where: { backupPolicyId: policyId, ...BACKUP },
                select: { id: true, serverId: true, environmentId: true },
            });
            await dataAccess.client.replica.deleteMany({ where: { id: { in: rows.map(({ id }) => id) } } });
            return rows;
        });
        const environmentId = removed[0]?.environmentId;
        if (environmentId)
            await this.publish(
                removed.map(({ serverId }) => serverId),
                environmentId,
            );
    }

    async tidy(now = new Date()): Promise<void> {
        await runSteps({
            "[WalStream] The WAL generations after a gap did not start.": () => this.startGapGenerations(),
        });
        const [policies, rows] = await Promise.all([
            dataAccess.client.backupPolicy.findMany({
                where: {
                    kind: "POSTGRES_PHYSICAL",
                    enabled: true,
                    deletedAt: null,
                    appId: { not: null },
                    app: { deletionStatus: null },
                },
                select: { id: true },
            }),
            dataAccess.client.replica.findMany({
                where: BACKUP,
                select: {
                    id: true,
                    backupPolicyId: true,
                    serverId: true,
                    environmentId: true,
                    desiredState: true,
                    drainingAt: true,
                },
            }),
        ]);
        const wanted = new Set(policies.map(({ id }) => id));
        const abandoned = new Set(rows.flatMap(({ backupPolicyId }) => (backupPolicyId ? [backupPolicyId] : [])));
        await eachApart(
            [...abandoned].filter((policyId) => !wanted.has(policyId)),
            1,
            (policyId) => `[WalStream] The stream of the deleted or disabled schedule ${policyId} was not removed.`,
            (policyId) => this.remove(policyId),
        );
        const handedOver = rows.filter(
            ({ desiredState, drainingAt }) =>
                desiredState !== "RUN" &&
                (!drainingAt || now.getTime() - drainingAt.getTime() >= WAL_STREAM_HANDOVER_MS),
        );
        if (handedOver.length > 0) {
            await dataAccess.client.replica.deleteMany({ where: { id: { in: handedOver.map(({ id }) => id) } } });
            await eachApart(
                [...new Set(handedOver.map(({ environmentId }) => environmentId))],
                1,
                (environmentId) => `[WalStream] Environment ${environmentId} was not published after a handover.`,
                (environmentId) =>
                    this.publish(
                        handedOver.filter((row) => row.environmentId === environmentId).map(({ serverId }) => serverId),
                        environmentId,
                    ),
            );
        }
        for (const { id } of policies)
            await this.reconcile(id).catch((error: unknown) =>
                console.error("[WalStream] A policy's WAL stream could not be placed; it retries.", { id, error }),
            );
        await this.startGenerationBases(
            policies.map(({ id }) => id),
            now,
        );
    }

    /** The data was not swapped, so the generation's stream does not wait for a new Replica of the database. */
    private async startGapGenerations() {
        const gapped = await dataAccess.client.replica.findMany({
            where: { ...BACKUP, desiredState: "RUN", lastExitOutput: { contains: WAL_GAP } },
            select: { id: true, backupPolicyId: true },
        });
        const startNext = async ({ id, backupPolicyId: policyId }: (typeof gapped)[number]) => {
            if (!policyId) return;
            await turns.run(policyId, () =>
                dataAccess.client.$transaction(async (tx) => {
                    const { count } = await tx.replica.updateMany({
                        where: { id, desiredState: "RUN" },
                        data: { desiredState: "DRAIN" },
                    });
                    if (count === 0) return;
                    await tx.backupPolicy.update({
                        where: { id: policyId },
                        data: { walGeneration: { increment: 1 } },
                    });
                    console.warn(
                        "[WalStream] The database removed WAL its stream had not received; the next WAL generation starts.",
                        { policyId, replicaId: id },
                    );
                }),
            );
        };
        await eachApart(
            gapped,
            1,
            ({ id }) => `[WalStream] The WAL generation after the gap of stream ${id} did not start.`,
            startNext,
        );
    }

    /** Until one completes, the generation has nothing to restore from. */
    private async startGenerationBases(policyIds: string[], now: Date) {
        const streaming = await dataAccess.client.replica.findMany({
            where: { backupPolicyId: { in: policyIds }, ...BACKUP, desiredState: "RUN", ready: true },
            select: { backupPolicy: { select: { id: true, organizationId: true, walGeneration: true } } },
        });
        const ready = streaming.flatMap(({ backupPolicy }) => (backupPolicy ? [backupPolicy] : []));
        if (ready.length === 0) return;
        const based = await dataAccess.client.backupPolicy.findMany({
            where: {
                OR: ready.map(({ id, walGeneration }) => ({
                    id,
                    runs: {
                        some: {
                            artifact: {
                                walGeneration,
                                OR: [
                                    { completedAt: { not: null }, deletedAt: null },
                                    { createdAt: { gt: new Date(now.getTime() - GENERATION_BASE_RETRY_MS) } },
                                ],
                            },
                        },
                    },
                })),
            },
            select: { id: true },
        });
        const basedIds = new Set(based.map(({ id }) => id));
        for (const policy of ready.filter(({ id }) => !basedIds.has(id))) {
            await backupExecutionService.startGenerationBase(policy.organizationId, policy.id).catch((error: unknown) =>
                console.error("[WalStream] The first Backup of a WAL generation did not start.", {
                    policyId: policy.id,
                    error,
                }),
            );
        }
    }

    /**
     * One stream, beside the database: an older stream on the same Server stops at once; one on another Server uploads
     * what it holds until its handover passed.
     */
    private async place(policy: StreamPolicy, appId: string, serverId: string): Promise<string[]> {
        const spec = await this.runnerSpec(policy, appId);
        const runtime = walStreamSpec();
        const configHash = walStreamConfigHash(runtime, spec);
        const running = await dataAccess.client.replica.findFirst({
            where: { backupPolicyId: policy.id, ...BACKUP, serverId, configHash, desiredState: "RUN" },
            select: { id: true },
        });
        if (running) return this.retireOthers(policy.id, running.id, serverId);
        const id = newReplicaId();
        await dataAccess.client.replica.create({
            data: {
                id,
                appId,
                environmentId: policy.environmentId ?? "",
                ...BACKUP,
                backupPolicyId: policy.id,
                serverId,
                runtimeSpecHash: await workloadDesiredService.keepSpec(runtime),
                configHash,
            },
        });
        try {
            await sealedArtifactService.sealForReplica(id, serverId, walStreamBundle(spec));
        } catch (error) {
            // A stream without its spec would never run; the next pass starts it again.
            await dataAccess.client.replica.deleteMany({ where: { id } });
            throw error;
        }
        return [serverId, ...(await this.retireOthers(policy.id, id, serverId))];
    }

    /**
     * Two streams of one database would compete for its slot, and one of an older generation would archive WAL of data
     * that was replaced.
     */
    private async retireOthers(policyId: string, keptId: string, serverId: string): Promise<string[]> {
        const others = await dataAccess.client.replica.findMany({
            where: { backupPolicyId: policyId, ...BACKUP, id: { not: keptId } },
            select: { id: true, serverId: true, desiredState: true },
        });
        const beside = others.filter((row) => row.serverId === serverId);
        const streaming = others.filter((row) => row.serverId !== serverId && row.desiredState === "RUN");
        await dataAccess.client.replica.deleteMany({ where: { id: { in: beside.map(({ id }) => id) } } });
        await this.drain(streaming.map(({ id }) => id));
        return [...beside, ...streaming].map((row) => row.serverId);
    }

    /**
     * Until the database runs again after its data was swapped, as on another Server after a Server loss, no stream of
     * the generation before streams, even on a Server that comes back meanwhile: it uploads what it holds, then stops.
     */
    private async stopStale(policy: StreamPolicy, appId: string): Promise<string[]> {
        const streaming = await dataAccess.client.replica.findMany({
            where: { backupPolicyId: policy.id, ...BACKUP, desiredState: "RUN" },
            select: { id: true, serverId: true, configHash: true },
        });
        if (streaming.length === 0) return [];
        const configHash = walStreamConfigHash(walStreamSpec(), await this.runnerSpec(policy, appId));
        const stale = streaming.filter((row) => row.configHash !== configHash);
        await this.drain(stale.map(({ id }) => id));
        return stale.map(({ serverId }) => serverId);
    }

    private async drain(ids: string[]) {
        if (ids.length === 0) return;
        await dataAccess.client.replica.updateMany({
            where: { id: { in: ids }, desiredState: "RUN" },
            data: { desiredState: "DRAIN", drainingAt: new Date() },
        });
    }

    /** No storage credential: the Agent writes it beside the spec. */
    private async runnerSpec(policy: StreamPolicy, appId: string) {
        const app = await appService.getExtendedForExecution(appId);
        if (app.project.organizationId !== policy.organizationId || app.environment.computeId !== policy.computeId)
            throw new ServiceException("PostgreSQL protection source is invalid.");
        const walPrefix = backupPolicyUtils.walPrefix(policy.organizationId, policy.id);
        return backupRunSpecModel.parse({
            version: 1,
            action: "WAL_STREAM",
            engine: "POSTGRESQL",
            organizationId: policy.organizationId,
            computeId: policy.computeId,
            environmentId: policy.environmentId,
            policyId: policy.id,
            runId: "wal-stream",
            artifactId: policy.id,
            objectKey: walPrefix,
            recoveryKey: CryptoUtils.decrypt(policy.encryptedRecoveryKey),
            database: backupRunnerDatabase(AppTemplateUtils.getDatabaseModelFromApp(app), policy.databaseVersion),
            wal: {
                slotName: walSlotName(policy.id),
                objectPrefix: walPrefix,
                generation: policy.walGeneration,
                credentialFile: WAL_CREDENTIAL_FILE,
                uploadIntervalSeconds: WAL_UPLOAD_SECONDS[walUploadModel.parse(policy.walUpload)],
            },
        });
    }

    /**
     * The slots that no schedule needs, which keep WAL the database can't delete. The worker asks again every few
     * minutes: a database that did not answer still has its slot, and a stream or base Backup that was still running
     * when its schedule went makes the slot again. It asks every database, as a Volume Backup restored onto another
     * App brings the slots of the database it was taken from.
     */
    async dropLeftSlots(): Promise<void> {
        const apps = await dataAccess.client.app.findMany({
            where: {
                appType: "POSTGRES",
                deletionStatus: null,
                replicaRows: { some: { role: "APP", desiredState: "RUN", ready: true } },
                environment: { compute: { status: { not: "UNREACHABLE" } } },
            },
            select: { id: true },
        });
        await mapConcurrent(apps, SLOT_DROP_CONCURRENCY, ({ id }) =>
            this.dropLeftSlotsOf(id).catch((error: unknown) =>
                console.warn("[WalStream] A database's left replication slots were not dropped; it retries.", {
                    appId: id,
                    error,
                }),
            ),
        );
    }

    async dropLeftSlotsOf(appId: string): Promise<void> {
        const app = await appService.getExtendedForExecution(appId);
        const slots = await postgresExecService.run(app, "SELECT slot_name FROM pg_replication_slots");
        for (const slot of slots.split("\n")) {
            const [, kind, ...id] = OWN_SLOT.exec(slot) ?? [];
            const policyId = id.join("-");
            if (!kind || (await this.slotUse(appId, policyId, kind)) === "NEEDED") continue;
            // Decided again while the App, which a schedule's changes hold, and the stream's turn are held: a schedule
            // turned on meanwhile keeps its slot.
            await appDeploymentService.withAppLock(appId, () =>
                turns.run(policyId, async () => {
                    const use = await this.slotUse(appId, policyId, kind);
                    if (use === "NEEDED") return;
                    const named = `FROM pg_replication_slots WHERE slot_name = '${slot}'`;
                    const release = `SELECT pg_terminate_backend(active_pid, ${SLOT_RELEASE_MS}) ${named} AND active_pid IS NOT NULL; `;
                    await postgresExecService.run(
                        app,
                        `${use === "LEFT" ? release : ""}SELECT pg_drop_replication_slot(slot_name) ${named} AND NOT active`,
                    );
                }),
            );
        }
    }

    /**
     * NEEDED by a schedule that is on or a base Backup still running; LEFT by a schedule of the App that is off or
     * deleted, so whatever still reads it stops; FOREIGN when the App never had its schedule, so a reader is not ours
     * to stop.
     */
    private async slotUse(appId: string, policyId: string, kind: string): Promise<"NEEDED" | "LEFT" | "FOREIGN"> {
        const policy = await dataAccess.client.backupPolicy.findFirst({
            where: { id: policyId, appId },
            select: { ...POLICY_SELECT, runs: { where: { activeKey: { not: null } }, take: 1, select: { id: true } } },
        });
        if (!policy) return "FOREIGN";
        return streams(policy) || (kind === "base" && policy.runs.length > 0) ? "NEEDED" : "LEFT";
    }

    private async publish(serverIds: string[], environmentId: string) {
        if (serverIds.length === 0) return;
        await workloadDesiredService.publish([...new Set(serverIds)]);
        await netConfigService.publishForEnvironment(environmentId);
    }
}

function streams(policy: StreamPolicy): policy is StreamPolicy & { appId: string; environmentId: string } {
    return (
        policy.kind === "POSTGRES_PHYSICAL" &&
        policy.enabled &&
        !policy.deletedAt &&
        Boolean(policy.appId) &&
        Boolean(policy.environmentId)
    );
}

/** After a data swap only a Replica started since counts, so no WAL of the old data reaches the new generation. */
async function databaseServer(appId: string, generationAt: Date | null) {
    const database = await dataAccess.client.replica.findFirst({
        where: {
            appId,
            role: "APP",
            desiredState: "RUN",
            ...(generationAt ? { ready: true, createdAt: { gt: generationAt } } : {}),
        },
        orderBy: [{ ready: "desc" }, { createdAt: "desc" }],
        select: { serverId: true },
    });
    return database?.serverId;
}

const postgresWalStreamService = new PostgresWalStreamService();
export default postgresWalStreamService;

import { randomUUID } from "node:crypto";
import type { Prisma, Task } from "@prisma/client";
import { formatBytes } from "@/shared/format/number";
import { backupRunSpecModel } from "@/shared/model/backup-run-spec.model";
import { ServiceException } from "@/shared/model/service.exception.model";
import dataAccess from "../adapters/db.client";
import { AppTemplateUtils } from "../apps/app-template.utils";
import fastployBackupsService, { type FastployBackupsUsage } from "../connections/fastploy-backups.service";
import taskService from "../runtime/task.service";
import { CryptoUtils } from "../utils/crypto.utils";
import { EnvVarUtils } from "../utils/env-var.utils";
import { backupRunChanged } from "./backup-live.utils";
import backupPolicyUtils, { databaseStopped, NOTHING_TO_BACK_UP, SCHEDULE_HOLDS_DATA } from "./backup-policy.utils";
import backupRetentionService from "./backup-retention.service";
import { backupRunnerDatabase, backupRunnerPhysicalPlan } from "./backup-runner-input.utils";
import backupStorageService from "./backup-storage.service";
import { backupTaskSource, RUNNER_TIMEOUT_SECONDS, runnerContainer, runnerImage } from "./backup-task.utils";
import { postgresBackupIdentity } from "./postgres-backup-identity.utils";

const executionPolicyInclude = {
    app: { include: { appPorts: true, environment: { include: { compute: true } }, project: true } },
    volume: true,
    storageConnection: true,
} as const;

type ExecutionPolicy = Prisma.BackupPolicyGetPayload<{ include: typeof executionPolicyInclude }>;
type ResolvedExecutionPolicy = ExecutionPolicy & {
    appId: string;
    app: NonNullable<ExecutionPolicy["app"]>;
    environmentId: string;
    databaseEngine: NonNullable<ExecutionPolicy["databaseEngine"]>;
    databaseVersion: string;
};
type AllowancePolicy = { id: string; computeId: string; appId: string | null; kind: string };
type PhysicalPlan = { type: "FULL" | "INCREMENTAL"; parent?: { id: string; objectKey: string | null } };
type Trigger = "MANUAL" | "SCHEDULED";

const FASTPLOY_BACKUPS_OFF =
    "Fastploy Backups is switched off on this installation. Back up to your own Storage Connection.";

function fastployBackupsFullMessage({ usedBytes, allowanceBytes }: FastployBackupsUsage) {
    return `Fastploy Backups is full: ${formatBytes(usedBytes)} of ${formatBytes(allowanceBytes)} used. Keep fewer Backups, or back up to your own Storage Connection.`;
}

const START_FIRST = "Start the database before backing it up.";
class BackupDeferred extends ServiceException {}

/** Stop takes the same App lock. Either it sees a pending Backup or the Backup sees the stopped database.
 * Do not consume a missed slot until the database has a ready Replica again.
 */
async function admit<T>(
    policy: AllowancePolicy,
    organizationId: string,
    trigger: Trigger,
    write: (tx: Prisma.TransactionClient) => Promise<T>,
) {
    if (policy.kind === "VOLUME") return write(dataAccess.client);
    return dataAccess.client.$transaction(async (tx) => {
        const appId = policy.appId;
        if (!appId) throw new ServiceException("Backup schedule not found.");
        await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${appId}, 0))`;
        await tx.$executeRaw`SELECT stack.id FROM "Stack" stack JOIN "StackMember" member ON member."stackId" = stack.id
            WHERE member."appId" = ${appId} ORDER BY stack.id FOR SHARE OF stack`;
        const eligible = await tx.backupPolicy.count({
            where: {
                organizationId,
                id: policy.id,
                appId,
                enabled: true,
                deletedAt: null,
                app: {
                    desiredState: "RUNNING",
                    stackMemberships: { none: { stack: { lifecycleStatus: "STOPPING" } } },
                    ...(trigger === "SCHEDULED"
                        ? { replicaRows: { some: { role: "APP", desiredState: "RUN", ready: true } } }
                        : {}),
                },
            },
        });
        if (!eligible) throw new BackupDeferred("Check that the schedule is on and the database is running.");
        return write(tx);
    });
}

class BackupExecutionService {
    async startManual(organizationId: string, policyId: string) {
        return this.start(organizationId, policyId, "MANUAL");
    }

    /** It runs even when Fastploy Backups is full, so no Restore waits on space. */
    async startSafety(organizationId: string, policyId: string) {
        return this.start(organizationId, policyId, "MANUAL", undefined, false);
    }

    /** As soon as the stream runs, not at the next scheduled time. */
    async startGenerationBase(organizationId: string, policyId: string) {
        return this.startScheduled(organizationId, policyId);
    }

    async startScheduled(organizationId: string, policyId: string, scheduleSlot?: Date) {
        try {
            return await this.start(organizationId, policyId, "SCHEDULED", scheduleSlot);
        } catch (error) {
            if (error instanceof BackupDeferred || (error as { code?: string }).code === "P2002") return undefined;
            throw error;
        }
    }

    private async start(
        organizationId: string,
        policyId: string,
        trigger: Trigger,
        scheduleSlot?: Date,
        withinAllowance = true,
    ) {
        const policy = await this.getPolicy(organizationId, policyId);
        if (databaseStopped(policy)) throw new BackupDeferred(START_FIRST);
        // Refused before any run is recorded, so a database not deployed yet has no failed Backup.
        if ((await dataAccess.client.backupPolicy.count({ where: { id: policy.id, ...SCHEDULE_HOLDS_DATA } })) === 0)
            throw new ServiceException(NOTHING_TO_BACK_UP);
        if (withinAllowance && policy.storageConnection.managed)
            await this.assertAllowance(organizationId, policy, trigger, scheduleSlot);
        const prepared = await this.prepareRun(organizationId, policy);
        const run = await this.createRun(policy, organizationId, trigger, scheduleSlot, prepared);
        if (!run.artifact) throw new Error("Backup artifact was not created.");
        try {
            await this.startAttempt(run.id, 1);
        } catch (error) {
            // A run cancelled or recovered meanwhile keeps the outcome it already has.
            await dataAccess.client.backupRun.updateMany({
                where: { id: run.id, status: { in: ["PENDING", "RUNNING"] } },
                data: {
                    status: "FAILED",
                    activeKey: null,
                    finishedAt: new Date(),
                    errorCode: "SCHEDULE_FAILED",
                    errorMessage:
                        error instanceof ServiceException
                            ? error.message
                            : "Couldn't start the Backup on your Compute. Try again.",
                },
            });
            backupRunChanged(run.id);
            throw error;
        }
        return run;
    }

    /**
     * Its credential writes only this run's objects, sealed to that Server. A retry starts after the worker deleted
     * what the attempt before left.
     */
    async startAttempt(runId: string, attempt: number): Promise<Task> {
        const run = await dataAccess.client.backupRun.findUniqueOrThrow({
            where: { id: runId },
            include: { artifact: { include: { parentArtifact: { select: { id: true, objectKey: true } } } } },
        });
        if (!run.artifact) throw new Error("Backup artifact was not created.");
        const policy = await this.getPolicy(run.organizationId, run.policyId);
        const app = { ...policy.app, variables: EnvVarUtils.decrypt(policy.app.encryptedVariables) };
        const database = AppTemplateUtils.getDatabaseModelFromApp(app);
        const physical = run.artifact.kind.startsWith("POSTGRES_PHYSICAL_")
            ? {
                  type: run.artifact.kind === "POSTGRES_PHYSICAL_FULL" ? ("FULL" as const) : ("INCREMENTAL" as const),
                  parent: run.artifact.parentArtifact ?? undefined,
              }
            : undefined;
        const objectKey = run.artifact.objectKey ?? backupPolicyUtils.objectKey(run.organizationId, policy.id, run.id);
        // With a credential that only reads the schedule's Backups.
        const parentStorage =
            physical?.type === "INCREMENTAL"
                ? await backupStorageService.runCredentials(policy, "RESTORE", run.id, policy.appId)
                : undefined;
        const spec = backupRunSpecModel.parse({
            version: 1,
            action: physical ? "PHYSICAL_BACKUP" : "BACKUP",
            engine: policy.databaseEngine,
            organizationId: run.organizationId,
            computeId: policy.computeId,
            environmentId: policy.environmentId,
            policyId: policy.id,
            runId: run.id,
            artifactId: run.artifact.id,
            objectKey,
            recoveryKey: CryptoUtils.decrypt(policy.encryptedRecoveryKey),
            sourceIdentityFingerprint: run.artifact.sourceIdentityFingerprint ?? undefined,
            database: backupRunnerDatabase(database, policy.databaseVersion, policy.databaseEngine),
            storage: await backupStorageService.runCredentials(policy, "BACKUP", run.id, policy.appId),
            physical: backupRunnerPhysicalPlan(physical, policy.id, objectKey, parentStorage),
        });
        const task = await taskService.startOwn({
            appId: policy.appId,
            source: backupTaskSource(run.id, attempt),
            timeoutSeconds: RUNNER_TIMEOUT_SECONDS,
            placement: "APP",
            needs: [],
            main: runnerContainer(spec),
            sidecars: [],
        });
        const started = await dataAccess.client.backupRun.updateMany({
            where: { id: run.id, status: { in: ["PENDING", "RUNNING"] } },
            data: { status: "RUNNING", startedAt: run.startedAt ?? new Date(), taskId: task.id, attemptCount: attempt },
        });
        backupRunChanged(run.id);
        if (started.count !== 1) {
            await taskService.cancel(task.id);
            throw new ServiceException("This Backup was stopped before it started.");
        }
        return task;
    }

    /**
     * When full, retention runs first, so a schedule that now keeps fewer Backups frees space. Nothing is deleted
     * beyond what retention keeps.
     */
    async assertAllowance(
        organizationId: string,
        policy: AllowancePolicy,
        trigger: Trigger,
        scheduleSlot: Date | undefined,
    ) {
        const refusal = await this.fastployBackupsRefusal(organizationId, policy);
        if (!refusal) return;
        if (trigger === "SCHEDULED") await this.recordRefusal(organizationId, policy, scheduleSlot, refusal);
        throw new ServiceException(refusal);
    }

    private async fastployBackupsRefusal(organizationId: string, policy: AllowancePolicy) {
        if (!fastployBackupsService.available()) return FASTPLOY_BACKUPS_OFF;
        const usage = await fastployBackupsService.usage(organizationId);
        if (usage.usedBytes < usage.allowanceBytes) return undefined;
        await backupRetentionService
            .enforce(policy.id)
            .catch((error) => console.error("[Backups] Retention before a refused Backup failed.", policy.id, error));
        return fastployBackupsFullMessage(usage);
    }

    private async recordRefusal(
        organizationId: string,
        policy: AllowancePolicy,
        scheduleSlot: Date | undefined,
        message: string,
    ) {
        const now = new Date();
        const refused = await admit(policy, organizationId, "SCHEDULED", (tx) =>
            tx.backupRun.create({
                data: {
                    organizationId,
                    computeId: policy.computeId,
                    policyId: policy.id,
                    trigger: "SCHEDULED",
                    scheduleSlot,
                    status: "FAILED",
                    startedAt: now,
                    finishedAt: now,
                    errorCode: message === FASTPLOY_BACKUPS_OFF ? "STORAGE_UNAVAILABLE" : "STORAGE_FULL",
                    errorMessage: message,
                },
            }),
        );
        backupRunChanged(refused.id);
    }

    private async prepareRun(organizationId: string, policy: ResolvedExecutionPolicy) {
        runnerImage();
        // Read from the policy, not the App service: deploys run through that service and back databases up first.
        const app = { ...policy.app, variables: EnvVarUtils.decrypt(policy.app.encryptedVariables) };
        this.validateSource(organizationId, policy.computeId, app.project.organizationId, app.environment.computeId);
        const database = AppTemplateUtils.getDatabaseModelFromApp(app);
        const runId = randomUUID();
        const physical =
            policy.kind === "POSTGRES_PHYSICAL" ? await this.physicalPlan(policy.id, policy.walGeneration) : undefined;
        const recoveryKey = CryptoUtils.decrypt(policy.encryptedRecoveryKey);
        const deployment = await dataAccess.client.appDeployment.findFirst({
            where: { appId: app.id, status: "APPLIED" },
            orderBy: { createdAt: "desc" },
            select: { postgresExtensions: true },
        });
        return {
            runId,
            artifactId: randomUUID(),
            objectKey: backupPolicyUtils.objectKey(organizationId, policy.id, runId),
            physical,
            sourceIdentityFingerprint: physical ? postgresBackupIdentity(recoveryKey, database) : undefined,
            databaseName: database.databaseName,
            postgresExtensions: deployment?.postgresExtensions ?? [],
        };
    }

    private async getPolicy(organizationId: string, policyId: string): Promise<ResolvedExecutionPolicy> {
        const policy = await dataAccess.client.backupPolicy.findFirst({
            where: { id: policyId, organizationId, deletedAt: null },
            include: executionPolicyInclude,
        });
        if (!policy?.app || !policy.environmentId || !policy.databaseEngine || !policy.databaseVersion) {
            throw new ServiceException("Backup schedule not found.");
        }
        if (!policy.enabled) throw new ServiceException("Turn this schedule on first.");
        if (!["DATABASE_LOGICAL", "POSTGRES_PHYSICAL"].includes(policy.kind)) {
            throw new ServiceException("Backup schedule not found.");
        }
        return policy as ResolvedExecutionPolicy;
    }

    private validateSource(
        organizationId: string,
        computeId: string,
        sourceOrganizationId: string,
        sourceComputeId: string,
    ): void {
        if (sourceOrganizationId !== organizationId || sourceComputeId !== computeId) {
            throw new ServiceException("Backup schedule not found.");
        }
    }

    private async createRun(
        policy: ResolvedExecutionPolicy,
        organizationId: string,
        trigger: Trigger,
        scheduleSlot: Date | undefined,
        prepared: Awaited<ReturnType<BackupExecutionService["prepareRun"]>>,
    ) {
        const { runId, artifactId, objectKey, physical, sourceIdentityFingerprint } = prepared;
        try {
            return await admit(policy, organizationId, trigger, (tx) =>
                tx.backupRun.create({
                    data: {
                        id: runId,
                        organizationId,
                        computeId: policy.computeId,
                        policyId: policy.id,
                        activeKey: policy.id,
                        trigger,
                        scheduleSlot,
                        status: "PENDING",
                        artifact: {
                            create: {
                                id: artifactId,
                                kind: physical ? `POSTGRES_PHYSICAL_${physical.type}` : "DATABASE_LOGICAL",
                                objectKey,
                                metadataObjectKey: `${objectKey}.metadata.json`,
                                encryptionFormat: "FPBACK02",
                                sourceDatabaseName: prepared.databaseName,
                                sourceIdentityFingerprint,
                                sourceVersion: policy.databaseVersion,
                                parentArtifactId: physical?.parent?.id,
                                walGeneration: physical ? policy.walGeneration : undefined,
                                postgresExtensions: prepared.postgresExtensions,
                            },
                        },
                    },
                    include: { artifact: true },
                }),
            );
        } catch (error) {
            if ((error as { code?: string }).code !== "P2002" || trigger === "SCHEDULED") throw error;
            throw new ServiceException("A Backup is already running for this schedule.");
        }
    }

    /** Full when the generation has none, when the last full one is a week old, or after 6 incremental ones. */
    private async physicalPlan(policyId: string, walGeneration: number): Promise<PhysicalPlan> {
        const ofGeneration = { deletedAt: null, walGeneration, run: { policyId, status: "COMPLETED" } };
        const [latest, latestFull] = await Promise.all([
            dataAccess.client.backupArtifact.findFirst({
                where: {
                    ...ofGeneration,
                    kind: { in: ["POSTGRES_PHYSICAL_FULL", "POSTGRES_PHYSICAL_INCREMENTAL"] },
                    objectKey: { not: null },
                },
                orderBy: { completedAt: "desc" },
                select: { id: true, objectKey: true, completedAt: true },
            }),
            dataAccess.client.backupArtifact.findFirst({
                where: { ...ofGeneration, kind: "POSTGRES_PHYSICAL_FULL" },
                orderBy: { completedAt: "desc" },
                select: { completedAt: true },
            }),
        ]);
        if (!latest?.completedAt || !latestFull?.completedAt) return { type: "FULL" };
        const incrementalCount = await dataAccess.client.backupArtifact.count({
            where: {
                ...ofGeneration,
                kind: "POSTGRES_PHYSICAL_INCREMENTAL",
                completedAt: { gt: latestFull.completedAt },
            },
        });
        const fullExpired = Date.now() - latestFull.completedAt.getTime() >= 7 * 24 * 60 * 60 * 1_000;
        if (fullExpired || incrementalCount >= 6) return { type: "FULL" };
        return { type: "INCREMENTAL", parent: latest };
    }
}

const backupExecutionService = new BackupExecutionService();
export default backupExecutionService;

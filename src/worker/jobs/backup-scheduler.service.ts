import type { Prisma } from "@prisma/client";
import dataAccess from "@/server/adapters/db.client";
import backupExecutionService from "@/server/backups/backup-execution.service";
import { SCHEDULE_HOLDS_DATA } from "@/server/backups/backup-policy.utils";
import backupPolicyRemovalService from "@/server/backups/backup-policy-removal.service";
import backupVerificationService from "@/server/backups/backup-verification.service";
import volumeBackupService from "@/server/backups/volume-backup.service";
import fastployBackupsService from "@/server/connections/fastploy-backups.service";
import { volumeWorkHolds } from "@/server/runtime/volume-work-holds.utils";
import { KeyedQueue } from "@/server/utils/keyed-queue.utils";
import backupTasksService from "./backup-tasks.service";
import scheduleService from "./schedule.service";

const POLICY_PREFIX = "backup-policy-";
const VERIFICATION_PREFIX = "backup-verification-";
const SWEEP_JOB = "fastploy-backups-sweep";
const RECONCILE_JOB = "backup-reconcile";
const SCHEDULES_JOB = "backup-schedules";

const scheduledPolicySelect = {
    id: true,
    organizationId: true,
    schedule: true,
    verificationMode: true,
    verificationSchedule: true,
    createdAt: true,
    kind: true,
    appId: true,
    volume: { select: { appId: true } },
    runs: {
        where: { trigger: "SCHEDULED", scheduleSlot: { not: null } },
        orderBy: { scheduleSlot: "desc" },
        take: 1,
        select: { scheduleSlot: true },
    },
} satisfies Prisma.BackupPolicySelect;
type ScheduledPolicy = Prisma.BackupPolicyGetPayload<{ select: typeof scheduledPolicySelect }>;

function startScheduled(policy: Pick<ScheduledPolicy, "id" | "organizationId" | "kind">, slot: Date) {
    const execution = policy.kind === "VOLUME" ? volumeBackupService : backupExecutionService;
    return execution.startScheduled(policy.organizationId, policy.id, slot);
}

class BackupSchedulerService {
    private readonly turns = new KeyedQueue();
    /** Unchanged, the jobs stay. */
    private scheduledFrom?: string;
    /** By policy, the Backup that waits for its database's upgrade; a worker that restarts finds it missed. */
    private readonly waiting = new Map<string, { policy: ScheduledPolicy; slot: Date }>();

    /** A policy change signals the worker, and a signal can be lost. */
    configure(): void {
        scheduleService.cancelJob(RECONCILE_JOB);
        scheduleService.scheduleJob(RECONCILE_JOB, "* * * * *", () => this.reconcileRuns(), 2 * 60_000);
        scheduleService.cancelJob(SCHEDULES_JOB);
        scheduleService.scheduleJob(SCHEDULES_JOB, "* * * * *", () => this.reconcile(), 5 * 60_000);
    }

    async reconcileRuns(): Promise<void> {
        await backupTasksService
            .reconcileOpen()
            .catch((error) => console.error("[BackupScheduler] Reconciling the backup runner's tasks failed.", error));
    }

    /**
     * Calls run one at a time: two at once would both schedule a policy's job, and the first could no longer be
     * cancelled.
     */
    reconcile(): Promise<void> {
        return this.turns.run("reconcile", async () => {
            await this.startWaiting();
            await this.replaceJobs();
        });
    }

    private async startWaiting(): Promise<void> {
        const waiting = [...this.waiting.values()];
        this.waiting.clear();
        for (const { policy, slot } of waiting)
            await this.startOnceUpgraded(policy, slot).catch((error) =>
                console.error("[BackupScheduler] Backup failed to start.", error),
            );
    }

    /** An upgrade holds its database stopped, and its Volume may hold a copy that goes when the upgrade fails. */
    private async startOnceUpgraded(policy: ScheduledPolicy, slot: Date): Promise<void> {
        const appId = policy.volume?.appId ?? policy.appId;
        const holds = appId ? await volumeWorkHolds([appId]) : undefined;
        if (appId && holds?.get(appId) === "UPGRADING") this.waiting.set(policy.id, { policy, slot });
        else await startScheduled(policy, slot);
    }

    private async replaceJobs(): Promise<void> {
        const policies = await dataAccess.client.backupPolicy.findMany({
            // One with nothing to back up yet is scheduled once its App first ran.
            where: {
                enabled: true,
                deletedAt: null,
                kind: { in: ["DATABASE_LOGICAL", "POSTGRES_PHYSICAL", "VOLUME"] },
                ...SCHEDULE_HOLDS_DATA,
            },
            select: scheduledPolicySelect,
        });
        const scheduledFrom = JSON.stringify(
            policies.map(({ id, schedule, verificationMode, verificationSchedule }) => [
                id,
                schedule,
                verificationMode,
                verificationSchedule,
            ]),
        );
        // Unchanged, the jobs stay and nothing was missed since they were made.
        if (scheduledFrom === this.scheduledFrom && scheduleService.getAllJobs().includes(SWEEP_JOB)) return;
        this.scheduledFrom = scheduledFrom;
        this.scheduleJobs(policies);
        await this.catchUp(policies);
    }

    private scheduleJobs(policies: ScheduledPolicy[]) {
        scheduleService.cancelJob(SWEEP_JOB);
        scheduleService.scheduleJob(SWEEP_JOB, "30 5 * * *", () => void this.sweepFastployBackups());
        for (const jobName of scheduleService.getAllJobs()) {
            if (jobName.startsWith(POLICY_PREFIX) || jobName.startsWith(VERIFICATION_PREFIX)) {
                scheduleService.cancelJob(jobName);
            }
        }
        for (const policy of policies) {
            scheduleService.scheduleJob(`${POLICY_PREFIX}${policy.id}`, policy.schedule, (fireDate) => {
                void this.startOnceUpgraded(policy, fireDate).catch((error) =>
                    console.error("[BackupScheduler] Backup failed to start.", error),
                );
            });
            if (policy.verificationMode === "SCHEDULED" && policy.verificationSchedule) {
                scheduleService.scheduleJob(
                    `${VERIFICATION_PREFIX}${policy.id}`,
                    policy.verificationSchedule,
                    (fireDate) => {
                        void this.startVerification(policy.organizationId, policy.id, fireDate).catch((error) =>
                            console.error("[BackupScheduler] Restore verification failed to start.", error),
                        );
                    },
                );
            }
        }
    }

    /** Such as while no worker ran or before the policy changed. */
    private async catchUp(policies: ScheduledPolicy[]) {
        await Promise.allSettled(
            policies.map(async (policy) => {
                const slot = CronExpressionParser.parse(policy.schedule, { currentDate: new Date(), tz: "Etc/UTC" })
                    .prev()
                    .toDate();
                const lastSlot = policy.runs[0]?.scheduleSlot;
                if (slot < policy.createdAt || (lastSlot && lastSlot >= slot)) return;
                await this.startOnceUpgraded(policy, slot);
            }),
        );
        await Promise.allSettled(
            policies
                .filter((policy) => policy.verificationMode === "SCHEDULED" && Boolean(policy.verificationSchedule))
                .map(async (policy) => {
                    const slot = CronExpressionParser.parse(policy.verificationSchedule as string, {
                        currentDate: new Date(),
                        tz: "Etc/UTC",
                    })
                        .prev()
                        .toDate();
                    if (slot < policy.createdAt) return;
                    const last = await dataAccess.client.backupVerification.findFirst({
                        where: {
                            trigger: "SCHEDULED",
                            scheduleSlot: { not: null },
                            artifact: { run: { policyId: policy.id, organizationId: policy.organizationId } },
                        },
                        orderBy: { scheduleSlot: "desc" },
                        select: { scheduleSlot: true },
                    });
                    if (last?.scheduleSlot && last.scheduleSlot >= slot) return;
                    await this.startVerification(policy.organizationId, policy.id, slot);
                }),
        );
    }

    private async startVerification(organizationId: string, policyId: string, scheduleSlot: Date): Promise<void> {
        const artifact = await dataAccess.client.backupArtifact.findFirst({
            where: {
                completedAt: { not: null },
                deletedAt: null,
                run: { organizationId, policyId, status: "COMPLETED" },
            },
            orderBy: { completedAt: "desc" },
            select: { id: true },
        });
        if (!artifact) return;
        await backupVerificationService.start(organizationId, artifact.id, {
            trigger: "SCHEDULED",
            scheduleSlot,
        });
    }

    async sweepFastployBackups(): Promise<void> {
        try {
            const count = await fastployBackupsService.sweep();
            if (count) console.log(`[BackupScheduler] Fastploy Backups deleted ${count} unneeded objects.`);
        } catch (error) {
            console.error("[BackupScheduler] Fastploy Backups sweep failed.", error);
        }
        await backupPolicyRemovalService
            .clearOwnStorage()
            .catch((error) =>
                console.error("[BackupScheduler] Own storage of deleted schedules was not cleared.", error),
            );
    }
}

const backupSchedulerService = new BackupSchedulerService();
export default backupSchedulerService;

import { CronExpressionParser } from "cron-parser";

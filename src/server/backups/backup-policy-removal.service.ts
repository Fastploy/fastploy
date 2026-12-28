import type { Prisma } from "@prisma/client";
import { ServiceException } from "@/shared/model/service.exception.model";
import { mapConcurrent } from "@/shared/utils/concurrency.utils";
import dataAccess from "../adapters/db.client";
import taskService from "../runtime/task.service";
import { ACTIVE_RESTORE_STATUSES } from "./backup-artifact-fence.utils";
import { backupRunChanged } from "./backup-live.utils";
import backupStorageService, { policyPrefix } from "./backup-storage.service";

const OPEN_RUNS = ["PENDING", "RUNNING"];
/** How long own storage is cleared again after a schedule is deleted, for what a late upload left. */
const LATE_UPLOADS_MS = 7 * 24 * 60 * 60 * 1000;

export const RESTORE_STILL_NEEDS_BACKUPS =
    "A restore still needs these Backups. Delete them once it ends, or once its database holds new data.";

/**
 * A restore from the schedules' Backups, or one they saved a copy for, that runs, or that left its database empty so
 * Undo restore needs them. A database being deleted, as `deletingAppId` is about to be, needs no Undo.
 */
export const restoresUsing = (policy: Prisma.BackupPolicyWhereInput, deletingAppId?: string) =>
    ({
        OR: [
            { artifact: { run: { policy } } },
            { preRestoreArtifact: { run: { policy } } },
            { preRestoreBackupRun: { policy } },
        ],
        AND: {
            OR: [
                { status: { in: ACTIVE_RESTORE_STATUSES } },
                {
                    databaseEmptied: true,
                    targetApp: { deletionStatus: null, ...(deletingAppId ? { id: { not: deletingAppId } } : {}) },
                },
            ],
        },
    }) satisfies Prisma.RestoreRunWhereInput;

type StoredPolicy = Prisma.BackupPolicyGetPayload<{ select: typeof storedPolicy }>;
const storedPolicy = { id: true, organizationId: true, storageConnectionId: true } satisfies Prisma.BackupPolicySelect;

/**
 * A deleted schedule's row stays, so a database whose schedule a person deleted gets no new default one and the
 * Fastploy Backups sweep knows its objects are no one's. Its Backups go at once; what its storage keeps after a failed
 * deletion, or a task writes after it, Fastploy Backups' daily sweep deletes (`fastploy-backups-sweep.utils.ts`), and
 * `clearOwnStorage` for a person's own storage.
 */
class BackupPolicyRemovalService {
    /** How many schedules it deleted. */
    async remove(where: Prisma.BackupPolicyWhereInput): Promise<number> {
        const policies = await dataAccess.client.backupPolicy.findMany({
            where: { ...where, deletedAt: null },
            select: storedPolicy,
        });
        if (policies.length === 0) return 0;
        const policyId = { in: policies.map(({ id }) => id) };
        const now = new Date();
        const stopped = await dataAccess.client.$transaction(async (tx) => {
            await tx.backupPolicy.updateMany({ where: { id: policyId }, data: { deletedAt: now, enabled: false } });
            // Marking them waits for a restore admitted meanwhile, which locks its Backup's row, so the check sees it.
            await tx.backupArtifact.updateMany({
                where: { deletedAt: null, run: { policyId } },
                data: { deletedAt: now, deletionStatus: "COMPLETED", deletionError: null },
            });
            if (await tx.restoreRun.findFirst({ where: restoresUsing({ id: policyId }), select: { id: true } }))
                throw new ServiceException(RESTORE_STILL_NEEDS_BACKUPS);
            const open = await tx.backupRun.findMany({
                where: { policyId, status: { in: OPEN_RUNS } },
                select: { id: true, taskId: true },
            });
            await tx.backupRun.updateMany({
                where: { id: { in: open.map(({ id }) => id) }, status: { in: OPEN_RUNS } },
                data: {
                    status: "CANCELLED",
                    activeKey: null,
                    errorCode: "CANCELLED_BY_USER",
                    errorMessage: "Its schedule was deleted.",
                    finishedAt: now,
                },
            });
            return open;
        });
        // Once their tasks ended, the run reconciler deletes what they wrote.
        for (const run of stopped) {
            if (run.taskId) await taskService.cancel(run.taskId);
            backupRunChanged(run.id);
        }
        await this.removeStored(policies);
        return policies.length;
    }

    /**
     * Fastploy Backups' sweep clears what is left in its own bucket; a person's own storage, which nothing else lists,
     * is cleared again daily until that worked, and for a week, for a WAL segment uploaded as the stream stopped.
     */
    async clearOwnStorage(now = new Date()): Promise<number> {
        const policies = await dataAccess.client.backupPolicy.findMany({
            where: {
                deletedAt: { not: null },
                OR: [{ storageClearedAt: null }, { deletedAt: { gte: new Date(now.getTime() - LATE_UPLOADS_MS) } }],
                storageConnection: { managed: false, deletedAt: null },
            },
            select: storedPolicy,
        });
        await this.removeStored(policies);
        return policies.length;
    }

    /**
     * A last try for the deleted schedules whose Backups own storage still holds, before its keys or their Compute go.
     * Answers the folders it could not delete.
     */
    async clearBeforeDeletion(of: { storageConnectionId: string } | { computeId: string }): Promise<string[]> {
        const policies = await dataAccess.client.backupPolicy.findMany({
            where: {
                ...of,
                deletedAt: { not: null },
                storageClearedAt: null,
                storageConnection: { managed: false, deletedAt: null },
            },
            select: storedPolicy,
        });
        const cleared = await this.removeStored(policies);
        return policies.filter((_, index) => !cleared[index]).map(policyPrefix);
    }

    /** Whether each one's storage deleted all it held. */
    private async removeStored(policies: StoredPolicy[]): Promise<boolean[]> {
        return mapConcurrent(policies, 4, async (policy) => {
            const problem = await backupStorageService.removePolicy(policy).then(
                () => null,
                (error: unknown) => {
                    console.error("[Backups] A deleted schedule's Backups could not be deleted.", policy.id, error);
                    return error instanceof Error ? error.message : String(error);
                },
            );
            await dataAccess.client.backupPolicy.updateMany({
                where: { id: policy.id },
                data: { storageClearedAt: problem === null ? new Date() : null, storageProblem: problem },
            });
            return problem === null;
        });
    }
}

const backupPolicyRemovalService = new BackupPolicyRemovalService();
export default backupPolicyRemovalService;

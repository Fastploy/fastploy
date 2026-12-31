import { randomUUID } from "node:crypto";
import type { Prisma } from "@prisma/client";
import { ServiceException } from "@/shared/model/service.exception.model";
import dataAccess from "../adapters/db.client";
import { signalNodeWork } from "../compute/node-work-signal.utils";
import { eachApart } from "../utils/pass.utils";
import { lockArtifactForUse } from "./backup-artifact-fence.utils";
import { backupRunChanged, verificationChanged } from "./backup-live.utils";
import { isRetried } from "./test-restore-failure.utils";

type VerificationOptions = {
    trigger?: "MANUAL" | "AFTER_BACKUP" | "SCHEDULED";
    scheduleSlot?: Date;
};

export type FailedTry = { id: string; volumeHandle: string | null };

const OPEN = ["PENDING", "RUNNING"];

/** No Server was asked for anything yet. Answers the Backups' runs. */
async function dropWaiting(tx: Prisma.TransactionClient, artifactId: string, scheduleSlot?: Date): Promise<string[]> {
    const { completedAt, run } = await tx.backupArtifact.findUniqueOrThrow({
        where: { id: artifactId },
        select: { completedAt: true, run: { select: { policyId: true } } },
    });
    if (!completedAt) return [];
    // Scheduled requests replace a waiting test by slot, even on the same Backup. Completion signals
    // can arrive out of order and replace only tests of earlier Backups.
    const older = scheduleSlot
        ? { OR: [{ scheduleSlot: null }, { scheduleSlot: { lte: scheduleSlot } }] }
        : { artifact: { OR: [{ completedAt: { lt: completedAt } }, { completedAt, id: { lt: artifactId } }] } };
    const where = {
        status: "PENDING",
        serverId: null,
        trigger: { not: "MANUAL" },
        AND: [{ artifact: { run: { policyId: run.policyId } } }, older],
    } satisfies Prisma.BackupVerificationWhereInput;
    const waiting = await tx.backupVerification.findMany({ where, select: { artifact: { select: { runId: true } } } });
    if (waiting.length === 0) return [];
    await tx.backupVerification.deleteMany({ where });
    return waiting.map(({ artifact }) => artifact.runId);
}

const deleteVolume = (
    tx: Prisma.TransactionClient,
    { handle, serverId, volumeBytes }: { handle: string; serverId: string; volumeBytes: bigint | null },
) => tx.volumeDeletion.create({ data: { handle, serverId, sizeBytes: volumeBytes ?? BigInt(0) } });

class BackupVerificationLifecycleService {
    /** A worker may stop after committing the Backup but before asking for its Test restore.
     * Only the latest is due, since it replaces tests still waiting for a Server.
     */
    async recoverMissing() {
        const missed = await dataAccess.client.$queryRaw<{ id: string }[]>`
            SELECT latest.id FROM "BackupPolicy" policy
            CROSS JOIN LATERAL (
                SELECT artifact.id FROM "BackupRun" run
                JOIN "BackupArtifact" artifact ON artifact."runId" = run.id
                WHERE run."policyId" = policy.id AND run.status = 'COMPLETED'
                    AND artifact."completedAt" IS NOT NULL AND artifact."deletedAt" IS NULL
                    AND artifact."deletionStatus" IS NULL
                ORDER BY artifact."completedAt" DESC, artifact.id DESC LIMIT 1
            ) latest
            WHERE policy.enabled AND policy."deletedAt" IS NULL AND policy."verificationMode" = 'AFTER_BACKUP'
            AND NOT EXISTS (SELECT FROM "BackupVerification" test WHERE test."artifactId" = latest.id)
        `;
        await eachApart(
            missed,
            4,
            ({ id }) => `[BackupVerification] Missing Test restore for ${id}.`,
            ({ id }) => this.create(randomUUID(), id, { trigger: "AFTER_BACKUP" }),
        );
    }

    /**
     * One nobody asked for takes the place of the schedule's earlier ones that still wait for a Server, which would
     * only keep their Backups from retention.
     */
    async create(id: string, artifactId: string, options: VerificationOptions) {
        const asked = (options.trigger ?? "MANUAL") === "MANUAL";
        try {
            const { created, replaced } = await dataAccess.client.$transaction(async (tx) => {
                await lockArtifactForUse(tx, artifactId);
                if (options.trigger === "AFTER_BACKUP") {
                    // The completion signal and the minute sweep may both have observed the same missing test.
                    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`verify:${artifactId}`}, 0))`;
                    const existing = await tx.backupVerification.findFirst({
                        where: { artifactId, trigger: "AFTER_BACKUP" },
                    });
                    if (existing) return { created: existing, replaced: [] };
                }
                const replaced = asked ? [] : await dropWaiting(tx, artifactId, options.scheduleSlot);
                const created = await tx.backupVerification.create({
                    data: {
                        id,
                        artifactId,
                        activeKey: artifactId,
                        status: "PENDING",
                        trigger: options.trigger ?? "MANUAL",
                        scheduleSlot: options.scheduleSlot,
                        volumeHandle: randomUUID(),
                    },
                });
                return { created, replaced };
            });
            for (const runId of replaced) backupRunChanged(runId);
            return created;
        } catch (error) {
            if ((error as { code?: string }).code === "P2002") {
                throw new ServiceException("A test restore is already running for this Backup.");
            }
            throw error;
        }
    }

    /**
     * Answers whether it ended: false when it goes on with a second try. Its throwaway Volume names the try that
     * failed, so a failure told twice or late ends no second try.
     */
    async fail(failed: FailedTry, errorCode: string, errorMessage: string): Promise<boolean> {
        if (isRetried(errorCode) && (await this.retry(failed, errorCode, errorMessage))) return false;
        const { count } = await dataAccess.client.backupVerification.updateMany({
            where: { ...failed, status: { in: OPEN } },
            data: { activeKey: null, errorCode, errorMessage, finishedAt: new Date(), status: "FAILED" },
        });
        await this.release(failed.id);
        return count > 0;
    }

    /**
     * So nobody is alerted to a Backup because its Server or its storage failed for a moment. It waits for a Server
     * again, with a throwaway Volume of its own. Someone who asked for a Test restore is told at once instead.
     */
    private async retry(failed: FailedTry, errorCode: string, errorMessage: string): Promise<boolean> {
        const { id, volumeHandle: handle } = failed;
        const first = await dataAccess.client.backupVerification.findFirst({
            where: { ...failed, status: { in: OPEN }, attempt: 1, trigger: { not: "MANUAL" } },
            select: { volumeBytes: true, serverId: true },
        });
        if (!first) return false;
        const { volumeBytes, serverId } = first;
        const retried = await dataAccess.client.$transaction(async (tx) => {
            const { count } = await tx.backupVerification.updateMany({
                where: { ...failed, status: { in: OPEN }, attempt: 1 },
                data: {
                    attempt: 2,
                    status: "PENDING",
                    taskId: null,
                    startedAt: null,
                    serverId: null,
                    volumeBytes: null,
                    volumeHandle: randomUUID(),
                    errorMessage: null,
                },
            });
            if (count === 1 && handle && serverId) await deleteVolume(tx, { handle, serverId, volumeBytes });
            return count === 1;
        });
        if (!retried) return false;
        console.warn("[BackupVerification] A Test restore is tried once more.", { id, errorCode, errorMessage });
        verificationChanged(id);
        if (serverId) signalNodeWork(serverId);
        return true;
    }

    /** One its task ended without recording why, such as on its App's deletion, closes here too. */
    async cancel(id: string): Promise<void> {
        await dataAccess.client.backupVerification.updateMany({
            where: { id, status: { in: OPEN } },
            data: {
                activeKey: null,
                errorCode: "CANCELLED_BY_USER",
                errorMessage: "Cancelled.",
                finishedAt: new Date(),
                status: "CANCELLED",
            },
        });
        await this.release(id);
    }

    /** The deletion waits for its task to stop. */
    async release(id: string): Promise<void> {
        const verification = await dataAccess.client.backupVerification.findUnique({
            where: { id },
            select: { status: true, volumeHandle: true, volumeBytes: true, serverId: true },
        });
        const handle = verification?.volumeHandle;
        if (!handle || OPEN.includes(verification.status)) return;
        const { serverId, volumeBytes } = verification;
        const released = await dataAccess.client.$transaction(async (tx) => {
            const claimed = await tx.backupVerification.updateMany({
                where: { id, volumeHandle: handle, status: { notIn: OPEN } },
                data: { volumeHandle: null },
            });
            if (claimed.count !== 1 || !serverId) return false;
            await deleteVolume(tx, { handle, serverId, volumeBytes });
            return true;
        });
        if (released && serverId) signalNodeWork(serverId);
    }

    async releaseEnded(): Promise<void> {
        const ended = await dataAccess.client.backupVerification.findMany({
            where: { volumeHandle: { not: null }, status: { notIn: OPEN } },
            select: { id: true },
        });
        await eachApart(
            ended,
            4,
            ({ id }) => `[BackupVerification] The Volume of Test restore ${id} was not released.`,
            ({ id }) => this.release(id),
        );
    }
}

const backupVerificationLifecycleService = new BackupVerificationLifecycleService();
export default backupVerificationLifecycleService;

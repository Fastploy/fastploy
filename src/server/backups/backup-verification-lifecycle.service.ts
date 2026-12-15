import { randomUUID } from "node:crypto";
import type { Prisma } from "@prisma/client";
import { ServiceException } from "@/shared/model/service.exception.model";
import dataAccess from "../adapters/db.client";
import { signalNodeWork } from "../compute/node-work-signal.utils";
import { eachApart } from "../utils/pass.utils";
import { lockArtifactForUse } from "./backup-artifact-fence.utils";
import { backupRunChanged } from "./backup-live.utils";

type VerificationOptions = {
    trigger?: "MANUAL" | "AFTER_BACKUP" | "SCHEDULED";
    scheduleSlot?: Date;
};

const OPEN = ["PENDING", "RUNNING"];

/** No Server was asked for anything yet. Answers the Backups' runs. */
async function dropWaiting(tx: Prisma.TransactionClient, artifactId: string): Promise<string[]> {
    const where = {
        status: "PENDING",
        serverId: null,
        trigger: { not: "MANUAL" },
        artifact: { run: { policy: { runs: { some: { artifact: { id: artifactId } } } } } },
    } satisfies Prisma.BackupVerificationWhereInput;
    const waiting = await tx.backupVerification.findMany({ where, select: { artifact: { select: { runId: true } } } });
    if (waiting.length === 0) return [];
    await tx.backupVerification.deleteMany({ where });
    return waiting.map(({ artifact }) => artifact.runId);
}

class BackupVerificationLifecycleService {
    /**
     * One nobody asked for takes the place of the schedule's earlier ones that still wait for a Server, which would
     * only keep their Backups from retention.
     */
    async create(id: string, artifactId: string, options: VerificationOptions) {
        const asked = (options.trigger ?? "MANUAL") === "MANUAL";
        try {
            const { created, replaced } = await dataAccess.client.$transaction(async (tx) => {
                await lockArtifactForUse(tx, artifactId);
                const replaced = asked ? [] : await dropWaiting(tx, artifactId);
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

    async fail(id: string, errorCode: string, errorMessage: string): Promise<void> {
        await dataAccess.client.backupVerification.updateMany({
            where: { id, status: { in: OPEN } },
            data: { activeKey: null, errorCode, errorMessage, finishedAt: new Date(), status: "FAILED" },
        });
        await this.release(id);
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
            await tx.volumeDeletion.create({ data: { handle, serverId, sizeBytes: volumeBytes ?? BigInt(0) } });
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

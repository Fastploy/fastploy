import { randomUUID } from "node:crypto";
import { ServiceException } from "@/shared/model/service.exception.model";
import { mapConcurrent } from "@/shared/utils/concurrency.utils";
import dataAccess from "../adapters/db.client";
import { signalNodeWork } from "../compute/node-work-signal.utils";
import { lockArtifactForUse } from "./backup-artifact-fence.utils";

type VerificationOptions = {
    trigger?: "MANUAL" | "AFTER_BACKUP" | "SCHEDULED";
    scheduleSlot?: Date;
};

const OPEN = ["PENDING", "RUNNING"];

class BackupVerificationLifecycleService {
    async create(id: string, artifactId: string, options: VerificationOptions) {
        try {
            return await dataAccess.client.$transaction(async (tx) => {
                await lockArtifactForUse(tx, artifactId);
                return tx.backupVerification.create({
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
            });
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
        await mapConcurrent(ended, 4, ({ id }) => this.release(id));
    }
}

const backupVerificationLifecycleService = new BackupVerificationLifecycleService();
export default backupVerificationLifecycleService;

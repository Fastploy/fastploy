import { ServiceException } from "@/shared/model/service.exception.model";
import { mapConcurrent } from "@/shared/utils/concurrency.utils";
import dataAccess from "../adapters/db.client";
import { signalNodeWork } from "../compute/node-work-signal.utils";
import { imageBytes } from "../runtime/volume.utils";
import { lockArtifactForUse } from "./backup-artifact-fence.utils";

type VerificationOptions = {
    trigger?: "MANUAL" | "AFTER_BACKUP" | "SCHEDULED";
    scheduleSlot?: Date;
};

type TestRestoreVolume = { volumeHandle: string; serverId: string };

const OPEN = ["PENDING", "RUNNING"];

class BackupVerificationLifecycleService {
    async create(id: string, artifactId: string, options: VerificationOptions, volume?: TestRestoreVolume) {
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
                        ...volume,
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

    async markRunning(id: string, taskId: string): Promise<void> {
        await dataAccess.client.backupVerification.update({
            where: { id },
            data: { status: "RUNNING", startedAt: new Date(), taskId },
        });
    }

    async markScheduleFailed(id: string, errorMessage: string): Promise<void> {
        await this.fail(id, "SCHEDULE_FAILED", errorMessage);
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
            select: {
                status: true,
                volumeHandle: true,
                serverId: true,
                artifact: { select: { run: { select: { policy: { select: { volume: sizeSelect } } } } } },
            },
        });
        const handle = verification?.volumeHandle;
        if (!handle || OPEN.includes(verification.status)) return;
        const { serverId } = verification;
        const released = await dataAccess.client.$transaction(async (tx) => {
            const claimed = await tx.backupVerification.updateMany({
                where: { id, volumeHandle: handle, status: { notIn: OPEN } },
                data: { volumeHandle: null },
            });
            if (claimed.count !== 1 || !serverId) return false;
            const volume = verification.artifact.run.policy.volume;
            await tx.volumeDeletion.create({
                data: { handle, serverId, sizeBytes: BigInt(testRestoreImageBytes(volume)) },
            });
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

const sizeSelect = { select: { size: true, imageSize: true } } as const;

/** As large as the Volume, as a restore's new image is. */
export function testRestoreImageBytes(volume: { size: number; imageSize: number | null } | null) {
    return imageBytes(Math.max(volume?.size ?? 0, volume?.imageSize ?? 0));
}

const backupVerificationLifecycleService = new BackupVerificationLifecycleService();
export default backupVerificationLifecycleService;

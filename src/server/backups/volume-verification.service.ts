import { backupRunSpecModel } from "@/shared/model/backup-run-spec.model";
import { ServiceException } from "@/shared/model/service.exception.model";
import dataAccess from "../adapters/db.client";
import { imageBytes } from "../runtime/volume.utils";
import { CryptoUtils } from "../utils/crypto.utils";
import backupStorageService from "./backup-storage.service";
import { runnerContainer } from "./backup-task.utils";
import { volumeRestoreBytes } from "./restore-room.utils";
import type { TestRestore, TestRestoreKind } from "./test-restore.utils";
import { VOLUME_TASK_PATH } from "./volume-backup.service";

/** Nothing about the Volume or its App changes. */
class VolumeVerificationService implements TestRestoreKind {
    async plan({ artifact }: TestRestore) {
        const volume = await dataAccess.client.appVolume.findUnique({
            where: { id: artifact.run.policy.volumeId ?? "" },
            select: { serverId: true, size: true, imageSize: true },
        });
        if (!volume) throw new ServiceException("This Backup's Volume was deleted, so it can't be tested.");
        return {
            neededBytes: volumeRestoreBytes(artifact, imageBytes(Math.max(volume.size, volume.imageSize ?? 0))),
            needs: [],
            nearServerId: volume.serverId ?? undefined,
        };
    }

    /** The runner's credential only reads the schedule's Backups. */
    async containers({ id, artifact }: TestRestore, volumeHandle: string) {
        const { policy } = artifact.run;
        if (!artifact.objectKey || !policy.appId) throw new ServiceException("This Backup is no longer available.");
        const spec = backupRunSpecModel.parse({
            version: 1,
            action: "RESTORE",
            engine: "VOLUME",
            organizationId: artifact.run.organizationId,
            computeId: policy.computeId,
            environmentId: policy.environmentId,
            policyId: policy.id,
            runId: id,
            artifactId: artifact.id,
            objectKey: artifact.objectKey,
            recoveryKey: CryptoUtils.decrypt(policy.encryptedRecoveryKey),
            volume: { path: VOLUME_TASK_PATH },
            storage: await backupStorageService.runCredentials(policy, "RESTORE", id, policy.appId),
        });
        const main = runnerContainer(spec, [
            { volume: volumeHandle, path: VOLUME_TASK_PATH, readOnly: false, snapshot: null },
        ]);
        return { main, sidecars: [] };
    }
}

const volumeVerificationService = new VolumeVerificationService();
export default volumeVerificationService;

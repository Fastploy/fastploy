import { randomUUID } from "node:crypto";
import { backupRunSpecModel } from "@/shared/model/backup-run-spec.model";
import { ServiceException } from "@/shared/model/service.exception.model";
import dataAccess from "../adapters/db.client";
import { signalNodeWork } from "../compute/node-work-signal.utils";
import taskService from "../runtime/task.service";
import volumeService from "../runtime/volume.service";
import { CryptoUtils } from "../utils/crypto.utils";
import { verificationChanged } from "./backup-live.utils";
import backupStorageService from "./backup-storage.service";
import { RUNNER_TIMEOUT_SECONDS, runnerContainer, runnerImage, verificationTaskSource } from "./backup-task.utils";
import backupVerificationLifecycleService, { testRestoreImageBytes } from "./backup-verification-lifecycle.service";
import { VOLUME_TASK_PATH } from "./volume-backup.service";

export type TestRestoreImageWork = {
    kind: "volume.create";
    source: string;
    payload: { volume: string; sizeBytes: number };
};

type VerificationOptions = { trigger?: "MANUAL" | "AFTER_BACKUP" | "SCHEDULED"; scheduleSlot?: Date };

const MADE = ["READY", "RESIZING"];
/** What a Test restore that waits for room waits to make. */
const IMAGE = "the Volume its Test restore writes";
const NOT_STARTED = "Couldn't start the test restore on your Compute. Try again.";

/** Nothing about the Volume or its App changes. */
class VolumeVerificationService {
    async start(artifactId: string, volumeId: string | null, options: VerificationOptions) {
        const volume = volumeId
            ? await dataAccess.client.appVolume.findUnique({
                  where: { id: volumeId },
                  select: { serverId: true, state: true },
              })
            : null;
        if (!volume) throw new ServiceException("This Backup's Volume was deleted, so it can't be tested.");
        if (!volume.serverId || !MADE.includes(volume.state))
            throw new ServiceException("This Volume has not been made on a Server yet. Deploy its App first.");
        runnerImage();
        const verification = await backupVerificationLifecycleService.create(randomUUID(), artifactId, options, {
            volumeHandle: randomUUID(),
            serverId: volume.serverId,
        });
        signalNodeWork(volume.serverId);
        return verification;
    }

    /** The Agent counts an image queued for deletion until it is gone, so while its room is needed they wait for it. */
    async workFor(serverId: string): Promise<TestRestoreImageWork[]> {
        const verifications = await dataAccess.client.backupVerification.findMany({
            where: { serverId, status: "PENDING", taskId: null, volumeHandle: { not: null } },
            orderBy: { createdAt: "asc" },
            select: {
                id: true,
                errorMessage: true,
                volumeHandle: true,
                artifact: {
                    select: {
                        run: {
                            select: { policy: { select: { volume: { select: { size: true, imageSize: true } } } } },
                        },
                    },
                },
            },
        });
        const waiting = verifications.map(({ id, errorMessage }) => ({
            wait: errorMessage,
            keep: (from: string | null, to: string | null) => this.keepWait(id, to, from),
        }));
        if (await volumeService.holdsBack(serverId, IMAGE, waiting)) return [];
        return verifications.map(({ volumeHandle, artifact }) => ({
            kind: "volume.create",
            source: `create:${volumeHandle}`,
            payload: {
                volume: volumeHandle as string,
                sizeBytes: testRestoreImageBytes(artifact.run.policy.volume),
            },
        }));
    }

    /** Why it waits for its image, unless it no longer says `from`. */
    private async keepWait(id: string, errorMessage: string | null, from?: string | null) {
        const { count } = await dataAccess.client.backupVerification.updateMany({
            where: { id, status: "PENDING", taskId: null, errorMessage: from },
            data: { errorMessage },
        });
        if (count > 0) verificationChanged(id);
    }

    async isImage(handle: string): Promise<boolean> {
        const verification = await dataAccess.client.backupVerification.findUnique({
            where: { volumeHandle: handle },
            select: { id: true },
        });
        return verification !== null;
    }

    async recordImage(
        serverId: string,
        handle: string,
        outcome: { state: string; error: string | null },
    ): Promise<void> {
        const verification = await dataAccess.client.backupVerification.findUnique({
            where: { volumeHandle: handle },
            select: { id: true, status: true, taskId: true },
        });
        if (verification?.status !== "PENDING" || verification.taskId) return;
        if (outcome.state !== "SUCCEEDED") {
            const keep = (wait: string) => this.keepWait(verification.id, wait);
            if (await volumeService.waitForDeletions(serverId, outcome.error, IMAGE, keep)) return;
            await backupVerificationLifecycleService.fail(
                verification.id,
                "VOLUME_IMAGE_FAILED",
                `The Server couldn't make a Volume to test the restore in: ${outcome.error ?? "no reason given"}.`,
            );
            return;
        }
        await this.startTask(verification.id).catch((error: unknown) =>
            backupVerificationLifecycleService.fail(
                verification.id,
                "SCHEDULE_FAILED",
                error instanceof ServiceException ? error.message : NOT_STARTED,
            ),
        );
    }

    /** The runner's credential only reads the schedule's Backups. */
    private async startTask(verificationId: string): Promise<void> {
        const verification = await dataAccess.client.backupVerification.findUniqueOrThrow({
            where: { id: verificationId },
            include: { artifact: { include: { run: { include: { policy: true } } } } },
        });
        const { artifact, volumeHandle, serverId } = verification;
        const { policy } = artifact.run;
        if (!artifact.objectKey || !volumeHandle || !serverId || !policy.appId)
            throw new ServiceException("This Backup is no longer available.");
        const spec = backupRunSpecModel.parse({
            version: 1,
            action: "RESTORE",
            engine: "VOLUME",
            organizationId: artifact.run.organizationId,
            computeId: policy.computeId,
            environmentId: policy.environmentId,
            policyId: policy.id,
            runId: verification.id,
            artifactId: artifact.id,
            objectKey: artifact.objectKey,
            recoveryKey: CryptoUtils.decrypt(policy.encryptedRecoveryKey),
            volume: { path: VOLUME_TASK_PATH },
            storage: await backupStorageService.runCredentials(policy, "RESTORE", verification.id, policy.appId),
        });
        const task = await taskService.startOwn({
            appId: policy.appId,
            source: verificationTaskSource(verification.id),
            timeoutSeconds: RUNNER_TIMEOUT_SECONDS,
            placement: { serverId },
            needs: [],
            main: runnerContainer(spec, [
                { volume: volumeHandle, path: VOLUME_TASK_PATH, readOnly: false, snapshot: null },
            ]),
            sidecars: [],
        });
        const started = await dataAccess.client.backupVerification.updateMany({
            where: { id: verification.id, status: "PENDING", taskId: null },
            data: { status: "RUNNING", startedAt: new Date(), taskId: task.id, errorMessage: null },
        });
        // Stopped while its image was being made.
        if (started.count !== 1) await taskService.cancel(task.id);
    }
}

const volumeVerificationService = new VolumeVerificationService();
export default volumeVerificationService;

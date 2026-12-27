import { CatchUtils } from "@/shared/utils/catch.utils";
import dataAccess from "../adapters/db.client";
import databaseUpgradeService, { type UpgradeImageWork } from "../apps/database-upgrade.service";
import { signalNodeWork } from "../compute/node-work-signal.utils";
import volumeService, { type VolumeWork } from "../runtime/volume.service";
import volumeMoveService from "../runtime/volume-move.service";
import volumeMoveCopyService, { type CopyWork } from "../runtime/volume-move-copy.service";
import volumeRelocationService, { type ReturnWork } from "../runtime/volume-relocation.service";
import volumeSnapshotService, { type SnapshotWork } from "../runtime/volume-snapshot.service";
import backupPolicyService from "./backup-policy.service";
import backupVerificationService, { type TestRestoreImageWork } from "./backup-verification.service";
import databaseRestoreRunService from "./database-restore-run.service";
import volumeBackupService from "./volume-backup.service";
import volumeRestoreService, { type RestoreImageWork } from "./volume-restore.service";

type Outcome = { state: string; error: string | null; data?: unknown };

class VolumeWorkService {
    async workFor(
        serverId: string,
    ): Promise<
        (
            | VolumeWork
            | RestoreImageWork
            | TestRestoreImageWork
            | UpgradeImageWork
            | SnapshotWork
            | CopyWork
            | ReturnWork
        )[]
    > {
        const [volumes, restores, testRestores, upgrades, snapshots, copies, returned] = await Promise.all([
            volumeService.workFor(serverId),
            volumeRestoreService.workFor(serverId),
            backupVerificationService.workFor(serverId),
            databaseUpgradeService.workFor(serverId),
            volumeSnapshotService.workFor(serverId),
            volumeMoveCopyService.workFor(serverId),
            volumeRelocationService.workFor(serverId),
        ]);
        // Deletions and quarantines come last, after every image a Server makes or snapshots.
        const removing = (work: VolumeWork) => work.kind === "volume.delete" || work.kind === "volume.quarantine";
        return [
            ...volumes.filter((work) => !removing(work)),
            ...restores,
            ...testRestores,
            ...upgrades,
            ...snapshots,
            ...copies,
            ...returned,
            ...volumes.filter(removing),
        ];
    }

    /**
     * What a storage report lets go goes out now: a deletion whose image a stopped Replica unmounted, an image that
     * waited for the room a deleted one took, whichever flow makes it, and an unknown image to quarantine.
     */
    async reconcile(serverId: string) {
        if ((await this.workFor(serverId)).length > 0) signalNodeWork(serverId);
    }

    async recordResult(serverId: string, work: { kind: string; payload: unknown }, outcome: Outcome) {
        if (work.kind === "volumes.copy") {
            const moveId = await volumeMoveCopyService.record(serverId, work, outcome);
            // Its next step stops the Apps, which waits until this same Server applies that they stopped: the Agent
            // sends that only once this result is answered. The worker's job retries a step that failed.
            if (moveId) CatchUtils.detach(volumeMoveService.reconcile(moveId), `[VolumeMove] Move ${moveId}`);
            return;
        }
        if (work.kind === "volume.return")
            return volumeRelocationService.recordReturn(serverId, (work.payload as { volume: string }).volume, outcome);
        if (work.kind === "volume.snapshot" || work.kind === "volume.snapshotDelete")
            return this.recordSnapshot(serverId, work, outcome);
        const { volume: handle } = work.payload as { volume: string };
        if (work.kind === "volume.create" && (await backupVerificationService.isImage(handle)))
            return backupVerificationService.recordImage(serverId, handle, outcome);
        if (work.kind === "volume.clone" && (await databaseUpgradeService.isClone(handle)))
            return databaseUpgradeService.recordClone(serverId, handle, outcome);
        if (work.kind === "volume.clone" || (work.kind === "volume.create" && (await this.isReplacement(handle))))
            return volumeRestoreService.recordImage(serverId, handle, work.kind, outcome);
        if (await this.recordGrowth(serverId, work, outcome)) return;
        await this.recordOwn(serverId, work, handle, outcome);
    }

    /** The work of a Volume itself, which nothing else waits for. */
    private async recordOwn(
        serverId: string,
        work: { kind: string; payload: unknown },
        handle: string,
        outcome: Outcome,
    ) {
        const succeeded = outcome.state === "SUCCEEDED";
        if (work.kind === "volume.delete" && succeeded) await volumeRelocationService.recordDeleted(serverId, handle);
        await volumeService.recordResult(serverId, work, outcome);
        if (work.kind === "volume.create" && succeeded) await this.backUpByDefault(serverId, handle);
    }

    /** False for a Volume that a person made larger, and for any other work. */
    private async recordGrowth(serverId: string, work: { kind: string; payload: unknown }, outcome: Outcome) {
        if (work.kind !== "volume.resize") return false;
        const payload = work.payload as { volume: string; sizeBytes: number };
        return databaseRestoreRunService.recordGrowth(serverId, payload, outcome);
    }

    /**
     * Whichever way it was created. One whose schedule a person deleted keeps what it has; the worker's check every 5
     * minutes retries a failure.
     */
    private async backUpByDefault(serverId: string, handle: string) {
        const volume = await dataAccess.client.appVolume.findFirst({
            where: { handle, serverId },
            select: { id: true, app: { select: { project: { select: { organizationId: true } } } } },
        });
        if (!volume) return;
        await backupPolicyService
            .backUpVolumeByDefault(volume.app.project.organizationId, volume.id)
            .catch((error: unknown) => console.warn("[Backups] No default Volume Backups yet.", volume.id, error));
    }

    private async recordSnapshot(serverId: string, work: { kind: string; payload: unknown }, outcome: Outcome) {
        const waiting = await volumeSnapshotService.recordResult(serverId, work, {
            ...outcome,
            data: outcome.data ?? null,
        });
        if (!waiting) return;
        if (waiting.backupRunId) await volumeBackupService.snapshotTaken(waiting.backupRunId);
        for (const restoreId of waiting.restoreIds) await volumeRestoreService.reconcile(restoreId);
        for (const upgradeId of waiting.upgradeIds) await databaseUpgradeService.reconcile(upgradeId);
    }

    private async isReplacement(handle: string) {
        const restore = await dataAccess.client.restoreRun.findUnique({
            where: { replacementHandle: handle },
            select: { id: true },
        });
        return restore !== null;
    }
}

const volumeWorkService = new VolumeWorkService();
export default volumeWorkService;

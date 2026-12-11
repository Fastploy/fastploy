import dataAccess from "../adapters/db.client";
import { imageBytes } from "../runtime/volume.utils";
import backupStorageService from "./backup-storage.service";
import postgresPhysicalChainService from "./postgres-physical-chain.service";
import type { RecoveryMode } from "./postgres-physical-restore.service";
import { chainRestoreBytes, emptyDatabaseBytes, volumeRestoreBytes } from "./restore-room.utils";

const MIB = 1024 ** 2;

type Volume = { size: number; imageSize: number | null };

const megabytesOf = ({ size, imageSize }: Volume) => Math.max(size, imageSize ?? 0);

/** The size in MB of an image with room for `bytes`, the Volume's own when that has it. */
const withRoomFor = (volume: Volume, bytes: number) =>
    bytes > imageBytes(megabytesOf(volume)) ? Math.ceil(bytes / MIB) : megabytesOf(volume);

/**
 * A restore's new image has the room its restore needs, however full the Volume is: a Continuous PostgreSQL unpacks
 * its Backups and its WAL beside the database, and a database's Volume is most likely nearly full when nobody is there
 * to enlarge it. It never has less than the Volume.
 */
class RestoreRoomService {
    /** The new image's size in MB, and how much the restore writes of it at most. */
    async ofBackup(
        organizationId: string,
        { artifactId, recoveryMode }: { artifactId: string; recoveryMode?: RecoveryMode },
        volume: Volume,
    ) {
        const volumeBytes = imageBytes(megabytesOf(volume));
        const writtenBytes = recoveryMode
            ? await this.chainBytes(organizationId, artifactId, recoveryMode, volumeBytes)
            : volumeRestoreBytes(
                  await dataAccess.client.backupArtifact.findUniqueOrThrow({
                      where: { id: artifactId },
                      select: { fileBytes: true, fileCount: true, excessBytes: true },
                  }),
                  volumeBytes,
              );
        return { imageSize: withRoomFor(volume, writtenBytes), writtenBytes };
    }

    /** A restore point's copy shares its blocks and writes none. It is no smaller than the restore point. */
    async ofSnapshot(snapshotId: string, volume: Volume) {
        const { sizeBytes } = await dataAccess.client.volumeSnapshot.findUniqueOrThrow({
            where: { id: snapshotId },
            select: { sizeBytes: true },
        });
        return { imageSize: withRoomFor(volume, Number(sizeBytes ?? 0)), writtenBytes: 0 };
    }

    /** The size in MB of the empty image a database starts in on another Server before its dump is restored. */
    async ofEmptyDatabase(artifactId: string, volume: Volume & { allocatedBytes: number | null }) {
        const { rawSizeBytes, run } = await dataAccess.client.backupArtifact.findUniqueOrThrow({
            where: { id: artifactId },
            select: { rawSizeBytes: true, run: { select: { policy: { select: { databaseEngine: true } } } } },
        });
        const dump = { dumpBytes: Number(rawSizeBytes ?? 0), engine: run.policy.databaseEngine };
        const { allocatedBytes } = volume;
        return withRoomFor(
            volume,
            emptyDatabaseBytes(dump, { allocatedBytes, imageBytes: imageBytes(megabytesOf(volume)) }),
        );
    }

    private async chainBytes(organizationId: string, artifactId: string, mode: RecoveryMode, volumeBytes: number) {
        const { chain, tip, policy } = await postgresPhysicalChainService.resolveWithPolicy(organizationId, artifactId);
        const replays = mode !== "RECOVERY_POINT" && policy && tip;
        const walBytes = replays ? await backupStorageService.walBytesAfter(policy, tip) : 0;
        return chainRestoreBytes({ chain, walBytes }, volumeBytes);
    }
}

const restoreRoomService = new RestoreRoomService();
export default restoreRoomService;

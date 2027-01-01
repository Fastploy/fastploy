import { mapConcurrent } from "@/shared/utils/concurrency.utils";
import dataAccess from "../adapters/db.client";
import { CryptoUtils } from "../utils/crypto.utils";
import { claimArtifactForDeletion } from "./backup-artifact-fence.utils";
import { STOPPED_DATABASE_SCHEDULE } from "./backup-policy.utils";
import backupRetentionUtils, { BACKUP_USES } from "./backup-retention.utils";
import backupStorageService from "./backup-storage.service";
import { lsnValue } from "./wal-archive.utils";

const DELETION_CONCURRENCY = 4;

/** No Server ever holds a credential that deletes a Backup: only the control plane's key does. */
class BackupRetentionService {
    async enforce(policyId: string): Promise<void> {
        const policy = await dataAccess.client.backupPolicy.findFirst({
            where: { id: policyId, deletedAt: null, NOT: STOPPED_DATABASE_SCHEDULE },
        });
        if (!policy || !backupRetentionUtils.enforces(policy)) return;
        const artifacts = await dataAccess.client.backupArtifact.findMany({
            where: {
                deletedAt: null,
                completedAt: { not: null },
                run: { policyId, status: "COMPLETED" },
            },
            include: { _count: { select: BACKUP_USES } },
            orderBy: { completedAt: "desc" },
        });
        const artifactById = new Map(artifacts.map((artifact) => [artifact.id, artifact]));
        const protectedIds = artifacts.filter((artifact) => backupRetentionUtils.inUse(artifact)).map(({ id }) => id);
        const expiredIds = backupRetentionUtils.deletableArtifactIds(policy, artifacts, protectedIds);
        const deleted = await mapConcurrent(expiredIds, DELETION_CONCURRENCY, async (artifactId) => {
            const artifact = artifactById.get(artifactId);
            return artifact ? this.remove(policy, artifact) : false;
        });
        // A restore admitted since planning can have kept a Backup and the WAL it needs.
        if (policy.kind !== "POSTGRES_PHYSICAL" || !deleted.length || !deleted.every(Boolean)) return;
        const kept = await dataAccess.client.backupArtifact.findMany({
            where: { deletedAt: null, completedAt: { not: null }, run: { policyId, status: "COMPLETED" } },
            select: { walGeneration: true, timelineId: true, walStart: true },
        });
        const points = this.walRetentionPoints(kept);
        if (!points.length) {
            console.warn("[Backups] Keeping all WAL because recovery metadata is incomplete.", policyId);
            return;
        }
        await backupStorageService
            .removeWal(policy, CryptoUtils.decrypt(policy.encryptedRecoveryKey), points)
            .catch((error) =>
                console.error("[Backups] The WAL no Backup needs could not be deleted.", policy.id, error),
            );
    }

    private async claim(artifactId: string): Promise<boolean> {
        return dataAccess.client.$transaction((tx) => claimArtifactForDeletion(tx, artifactId));
    }

    private async remove(
        policy: { id: string; organizationId: string; storageConnectionId: string },
        artifact: { id: string; runId: string },
    ): Promise<boolean> {
        if (!(await this.claim(artifact.id))) return false;
        try {
            await dataAccess.client.backupArtifact.update({
                where: { id: artifact.id },
                data: { deletionStatus: "RUNNING" },
            });
            await backupStorageService.removeRun(policy, artifact.runId);
            await dataAccess.client.backupArtifact.update({
                where: { id: artifact.id },
                data: { deletedAt: new Date(), deletionStatus: "COMPLETED", deletionError: null },
            });
            return true;
        } catch (error) {
            console.error("[Backups] An expired Backup could not be deleted.", artifact.id, error);
            await dataAccess.client.backupArtifact.update({
                where: { id: artifact.id },
                data: {
                    deletionStatus: "FAILED",
                    deletionError: "Couldn't delete the expired Backup from its storage. Fastploy retries it.",
                },
            });
            return false;
        }
    }

    /** The WAL before it is not replayed. */
    private walRetentionPoints(
        artifacts: Array<{ walGeneration: number | null; timelineId: string | null; walStart: string | null }>,
    ): Array<{ generation: number; timelineId: string; lsn: string }> {
        const minimum = new Map<string, { generation: number; timelineId: string; value: bigint; lsn: string }>();
        for (const artifact of artifacts) {
            const point = this.walPoint(artifact.timelineId, artifact.walStart);
            if (!point || !artifact.walGeneration) return [];
            const line = `${artifact.walGeneration}/${point.timelineId}`;
            const current = minimum.get(line);
            if (!current || point.value < current.value)
                minimum.set(line, { generation: artifact.walGeneration, ...point });
        }
        return [...minimum.values()].map(({ generation, timelineId, lsn }) => ({ generation, timelineId, lsn }));
    }

    private walPoint(timelineId: string | null, lsn: string | null) {
        const value = lsn ? lsnValue(lsn) : undefined;
        if (!timelineId || !lsn || value === undefined) return undefined;
        return { timelineId, lsn, value };
    }
}

const backupRetentionService = new BackupRetentionService();
export default backupRetentionService;

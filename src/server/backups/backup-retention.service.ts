import { mapConcurrent } from "@/shared/utils/concurrency.utils";
import dataAccess from "../adapters/db.client";
import { CryptoUtils } from "../utils/crypto.utils";
import { ACTIVE_RESTORE_STATUSES, claimArtifactForDeletion } from "./backup-artifact-fence.utils";
import backupRetentionUtils from "./backup-retention.utils";
import backupStorageService from "./backup-storage.service";
import { lsnValue } from "./wal-archive.utils";

const DELETION_CONCURRENCY = 4;
/** One that left its database empty can still be undone, from its Backup's row with the copy saved first. */
const RESTORES_IN_NEED = {
    where: {
        OR: [{ status: { in: ACTIVE_RESTORE_STATUSES } }, { databaseEmptied: true, targetAppId: { not: null } }],
    },
    select: { id: true },
};

/** No Server ever holds a credential that deletes a Backup: only the control plane's key does. */
class BackupRetentionService {
    async enforce(policyId: string): Promise<void> {
        const policy = await dataAccess.client.backupPolicy.findFirst({
            where: { id: policyId, deletedAt: null },
        });
        if (!policy?.environmentId || !policy.appId) return;
        if (policy.kind === "VOLUME" ? !policy.volumeId : !policy.databaseEngine) return;
        const artifacts = await dataAccess.client.backupArtifact.findMany({
            where: {
                deletedAt: null,
                completedAt: { not: null },
                run: { policyId, status: "COMPLETED" },
            },
            include: {
                restoreRuns: RESTORES_IN_NEED,
                safetyForRestores: RESTORES_IN_NEED,
                verifications: { where: { activeKey: { not: null } }, select: { id: true } },
            },
            orderBy: { completedAt: "desc" },
        });
        const artifactById = new Map(artifacts.map((artifact) => [artifact.id, artifact]));
        const protectedIds = artifacts
            .filter(
                (artifact) =>
                    artifact.restoreRuns.length > 0 ||
                    artifact.safetyForRestores.length > 0 ||
                    artifact.verifications.length > 0,
            )
            .map(({ id }) => id);
        const expiredIds = backupRetentionUtils.deletableArtifactIds(policy, artifacts, protectedIds);
        const deleted = await mapConcurrent(expiredIds, DELETION_CONCURRENCY, async (artifactId) => {
            const artifact = artifactById.get(artifactId);
            return artifact ? this.remove(policy, artifact) : false;
        });
        if (policy.kind !== "POSTGRES_PHYSICAL" || !deleted.some(Boolean)) return;
        const kept = artifacts.filter(({ id }) => !expiredIds.includes(id));
        await backupStorageService
            .removeWal(policy, CryptoUtils.decrypt(policy.encryptedRecoveryKey), this.walRetentionPoints(kept))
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
            if (!point || !artifact.walGeneration) continue;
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

import { backupRunSpecModel } from "@/shared/model/backup-run-spec.model";
import { ServiceException } from "@/shared/model/service.exception.model";
import dataAccess from "../adapters/db.client";
import appService from "../apps/app.service";
import { AppTemplateUtils } from "../apps/app-template.utils";
import volumeService from "../runtime/volume.service";
import { CryptoUtils } from "../utils/crypto.utils";
import backupPolicyUtils from "./backup-policy.utils";
import { backupRunnerDatabase, backupRunnerRestoreArtifacts } from "./backup-runner-input.utils";
import backupStorageService from "./backup-storage.service";
import { runnerContainer } from "./backup-task.utils";
import postgresPhysicalChainService from "./postgres-physical-chain.service";
import { walGenerationPrefix } from "./postgres-wal-stream.utils";
import { chainRestoreBytes } from "./restore-room.utils";
import type { TestRestore, TestRestoreKind } from "./test-restore.utils";
import { VOLUME_TASK_PATH } from "./volume-backup.service";

const RUNNER_UID = 65_532;

/**
 * A Test restore of the schedule's newest Backup replays the WAL of its generation, whoever started it, so the WAL is
 * tested too and the Test restore says up to when the schedule is restorable.
 */
class PostgresPhysicalVerificationService implements TestRestoreKind {
    async plan(test: TestRestore) {
        const { chain, tip, policy, includeWal } = await this.chainOf(test);
        const [volume, walBytes] = await Promise.all([
            volumeService.dataVolumeOf(policy.appId),
            includeWal ? backupStorageService.walBytesAfter(policy, tip) : 0,
        ]);
        const chainBytes = chain.map(({ rawSizeBytes }) => Number(rawSizeBytes ?? 0));
        return {
            neededBytes: chainRestoreBytes({ chainBytes, walBytes }, volume?.imageBytes ?? null),
            needs: [],
        };
    }

    async containers(test: TestRestore, volumeHandle: string) {
        const { chain, tip, policy, includeWal } = await this.chainOf(test);
        const { organizationId } = test.artifact.run;
        const app = await appService.getExtendedForExecution(policy.appId);
        const spec = backupRunSpecModel.parse({
            version: 1,
            action: "PHYSICAL_RESTORE",
            engine: "POSTGRESQL",
            organizationId,
            computeId: policy.computeId,
            environmentId: policy.environmentId,
            policyId: policy.id,
            runId: test.id,
            artifactId: test.artifactId,
            objectKey: tip.objectKey,
            recoveryKey: CryptoUtils.decrypt(policy.encryptedRecoveryKey),
            database: backupRunnerDatabase(AppTemplateUtils.getDatabaseModelFromApp(app), policy.databaseVersion),
            volume: { path: VOLUME_TASK_PATH },
            storage: await backupStorageService.runCredentials(policy, "RESTORE", test.id, policy.appId),
            physicalRestore: {
                artifacts: backupRunnerRestoreArtifacts(chain),
                includeWal,
                walObjectPrefix:
                    includeWal && tip.walGeneration
                        ? walGenerationPrefix(backupPolicyUtils.walPrefix(organizationId, policy.id), tip.walGeneration)
                        : undefined,
                verify: true,
                ownerUid: RUNNER_UID,
                ownerGid: RUNNER_UID,
            },
        });
        const main = runnerContainer(spec, [
            { volume: volumeHandle, path: VOLUME_TASK_PATH, readOnly: false, snapshot: null },
        ]);
        return { main, sidecars: [] };
    }

    private async chainOf({ artifactId, artifact }: TestRestore) {
        const { chain, tip, policy } = await postgresPhysicalChainService.resolveWithPolicy(
            artifact.run.organizationId,
            artifactId,
        );
        if (!tip?.objectKey || !policy?.appId || !policy.environmentId || !policy.databaseVersion)
            throw new ServiceException("This Backup is no longer available.");
        return {
            chain,
            tip,
            policy: { ...policy, appId: policy.appId },
            includeWal: Boolean(tip.walGeneration) && (await isNewest(policy.id, artifactId)),
        };
    }
}

/** An older Backup's WAL replays past the Backups after it, which are tested themselves. */
async function isNewest(policyId: string, artifactId: string) {
    const newest = await dataAccess.client.backupArtifact.findFirst({
        where: { completedAt: { not: null }, deletedAt: null, run: { policyId, status: "COMPLETED" } },
        orderBy: { completedAt: "desc" },
        select: { id: true },
    });
    return newest?.id === artifactId;
}

const postgresPhysicalVerificationService = new PostgresPhysicalVerificationService();
export default postgresPhysicalVerificationService;

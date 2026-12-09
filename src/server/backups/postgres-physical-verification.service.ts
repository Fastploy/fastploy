import { randomUUID } from "node:crypto";
import { backupRunSpecModel } from "@/shared/model/backup-run-spec.model";
import { ServiceException } from "@/shared/model/service.exception.model";
import dataAccess from "../adapters/db.client";
import appService from "../apps/app.service";
import { AppTemplateUtils } from "../apps/app-template.utils";
import taskService from "../runtime/task.service";
import { CryptoUtils } from "../utils/crypto.utils";
import backupPolicyUtils from "./backup-policy.utils";
import { backupRunnerDatabase, backupRunnerRestoreArtifacts } from "./backup-runner-input.utils";
import backupStorageService from "./backup-storage.service";
import { RUNNER_TIMEOUT_SECONDS, runnerContainer, verificationTaskSource } from "./backup-task.utils";
import backupVerificationLifecycleService from "./backup-verification-lifecycle.service";
import postgresPhysicalChainService from "./postgres-physical-chain.service";
import { walGenerationPrefix } from "./postgres-wal-stream.utils";

const RUNNER_UID = 65_532;

type VerificationOptions = Parameters<typeof backupVerificationLifecycleService.create>[2];

/**
 * A Test restore of the schedule's newest Backup replays the WAL of its generation, whoever started it, so the WAL is
 * tested too and the Test restore says up to when the schedule is restorable.
 */
class PostgresPhysicalVerificationService {
    async start(organizationId: string, artifactId: string, options: VerificationOptions = {}) {
        const verification = await backupVerificationLifecycleService.create(randomUUID(), artifactId, options);
        try {
            const spec = await this.spec(organizationId, artifactId, verification.id);
            const task = await taskService.startOwn({
                appId: spec.appId,
                source: verificationTaskSource(verification.id),
                timeoutSeconds: RUNNER_TIMEOUT_SECONDS,
                placement: "ANY",
                needs: [],
                main: runnerContainer(spec.runner),
                sidecars: [],
            });
            await backupVerificationLifecycleService.markRunning(verification.id, task.id);
        } catch (error) {
            await backupVerificationLifecycleService.markScheduleFailed(
                verification.id,
                error instanceof ServiceException
                    ? error.message
                    : "Couldn't start the test restore on your Compute. Try again.",
            );
            throw error;
        }
        return verification;
    }

    private async spec(organizationId: string, artifactId: string, verificationId: string) {
        const { chain, tip, policy } = await postgresPhysicalChainService.resolveWithPolicy(organizationId, artifactId);
        if (!tip?.objectKey || !policy?.appId || !policy.environmentId || !policy.databaseVersion)
            throw new ServiceException("This Backup is no longer available.");
        const app = await appService.getExtendedForExecution(policy.appId);
        const includeWal = Boolean(tip.walGeneration) && (await isNewest(policy.id, artifactId));
        const runner = backupRunSpecModel.parse({
            version: 1,
            action: "PHYSICAL_RESTORE",
            engine: "POSTGRESQL",
            organizationId,
            computeId: policy.computeId,
            environmentId: policy.environmentId,
            policyId: policy.id,
            runId: verificationId,
            artifactId,
            objectKey: tip.objectKey,
            recoveryKey: CryptoUtils.decrypt(policy.encryptedRecoveryKey),
            database: backupRunnerDatabase(AppTemplateUtils.getDatabaseModelFromApp(app), policy.databaseVersion),
            storage: await backupStorageService.runCredentials(policy, "RESTORE", verificationId, policy.appId),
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
        return { appId: policy.appId, runner };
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

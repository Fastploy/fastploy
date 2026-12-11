import type { RestoreRun } from "@prisma/client";
import { dateFormat } from "@/shared/format/date";
import { backupRunSpecModel } from "@/shared/model/backup-run-spec.model";
import { ServiceException } from "@/shared/model/service.exception.model";
import dataAccess from "../adapters/db.client";
import appService from "../apps/app.service";
import { AppTemplateUtils } from "../apps/app-template.utils";
import { CryptoUtils } from "../utils/crypto.utils";
import backupPolicyUtils, { OLDER_GENERATION, PAUSED_BACKUPS } from "./backup-policy.utils";
import { backupRunnerDatabase, backupRunnerRestoreArtifacts } from "./backup-runner-input.utils";
import backupStorageService from "./backup-storage.service";
import { assertPostgresBackupIdentity } from "./postgres-backup-identity.utils";
import postgresPhysicalChainService from "./postgres-physical-chain.service";
import { walGenerationPrefix } from "./postgres-wal-stream.utils";
import { CAUGHT_UP_MS, isHole } from "./wal-archive.utils";

const POSTGRES_VOLUME_PATH = "/var/lib/fp-postgres";
const POSTGRES_USER = { uid: 70, gid: 70 };

const { formatDateTime } = dateFormat("UTC");

export type RecoveryMode = "RECOVERY_POINT" | "LATEST" | "POINT_IN_TIME";
type RestorePlan = { recoveryMode: RecoveryMode; recoveryTargetTime?: Date };
type Archive = Awaited<ReturnType<typeof backupStorageService.archiveEnd>>;

/**
 * The Volume is saved first and swapped in one transaction, and Undo restore brings the saved one back. Whatever
 * replaces the database's data starts the policy's next WAL generation.
 */
class PostgresPhysicalRestoreService {
    async plan(
        organizationId: string,
        artifactId: string,
        targetAppId: string,
        options: { mode?: RecoveryMode; targetTime?: Date } = {},
    ) {
        const { tip, policy } = await postgresPhysicalChainService.resolveWithPolicy(organizationId, artifactId);
        if (!policy?.appId || policy.appId !== targetAppId)
            throw new ServiceException("Restore into the database this Backup came from.");
        const app = await appService.getExtendedForExecution(targetAppId);
        assertPostgresBackupIdentity(
            tip?.sourceIdentityFingerprint,
            CryptoUtils.decrypt(policy.encryptedRecoveryKey),
            AppTemplateUtils.getDatabaseModelFromApp(app),
        );
        const mode = options.mode ?? "RECOVERY_POINT";
        const targetTime = mode === "POINT_IN_TIME" ? options.targetTime : undefined;
        validateRecoveryTarget(mode, targetTime, tip?.completedAt);
        if (mode !== "RECOVERY_POINT" && !tip?.walGeneration)
            throw new ServiceException("This Backup has no WAL to replay. Restore it as it was taken.");
        const volume = app.appVolumes.find(({ containerMountPath }) => containerMountPath === POSTGRES_VOLUME_PATH);
        if (app.replicas !== 1 || app.autoscalingEnabled || !volume || volume.sharedVolumeId)
            throw new ServiceException("To restore, run one replica on its own Volume, with autoscaling off.");
        return {
            volumeId: volume.id,
            environmentId: app.environmentId,
            recoveryMode: mode,
            recoveryTargetTime: targetTime,
        };
    }

    /**
     * Refuses a restore its storage already shows can't end, before anything is stopped. One to the latest data stops
     * its database first, and its WAL stream then archives what it wrote last: that works only from a Backup of the
     * WAL generation the stream archives, and from a running database only while its stream keeps up.
     */
    async assertArchiveReaches(
        organizationId: string,
        artifactId: string,
        { recoveryMode, recoveryTargetTime }: RestorePlan,
    ): Promise<void> {
        if (recoveryMode === "RECOVERY_POINT") return;
        const { chain, tip, policy } = await postgresPhysicalChainService.resolveWithPolicy(organizationId, artifactId);
        if (!policy?.appId || !tip?.walGeneration || !tip.timelineId || !tip.walEnd || !tip.completedAt) return;
        const recoveryKey = CryptoUtils.decrypt(policy.encryptedRecoveryKey);
        const { timelineId, walEnd, completedAt, walGeneration } = tip;
        const archive = await this.readable(artifactId, () =>
            backupStorageService.archiveEnd(policy, recoveryKey, walGeneration, { timelineId, walEnd }),
        );
        const end = newest([completedAt, archive.at, archive.confirmedServerTime]);
        if (recoveryTargetTime) return assertReached(recoveryTargetTime, end, archive);
        const refusal =
            (await this.streamRefusal(policy, policy.appId, walGeneration, end, archive)) ??
            (await this.readable(artifactId, () => this.storageRefusal(policy, policy.appId ?? "", artifactId, chain)));
        if (refusal) throw new ServiceException(`${refusal} Nothing was stopped or changed.`);
    }

    private async readable<T>(artifactId: string, read: () => Promise<T>): Promise<T> {
        return read().catch((error: unknown) => {
            if (error instanceof ServiceException) throw error;
            console.warn("[Restore] A database's archive could not be read.", { artifactId, error });
            throw new ServiceException(
                "The storage of this database's Backups can't be read, so nothing was stopped or changed. Try again.",
            );
        });
    }

    /** Why the database's last WAL would not reach the archive this Backup replays. */
    private async streamRefusal(
        policy: { id: string; enabled: boolean; walGeneration: number },
        appId: string,
        generation: number,
        end: Date,
        { missing, confirmedAt }: Archive,
    ): Promise<string | undefined> {
        const until = `Restore to a specific time up to ${formatDateTime(end, true)}`;
        if (generation !== policy.walGeneration)
            return `${OLDER_GENERATION} ${until}, or ${await this.newerBackup(policy)}.`;
        if (!policy.enabled) return `${PAUSED_BACKUPS} ${until}.`;
        if (isHole(missing, new Date()))
            return `WAL is missing from this database's archive, so this Backup restores no later than ${formatDateTime(end, true)}. ${until}, or restore from a newer Backup.`;
        if (confirmedAt && Date.now() - confirmedAt.getTime() < CAUGHT_UP_MS) return undefined;
        // The stream confirms only while its database answers, so a stopped or crashed one is restored without it.
        const running = await dataAccess.client.replica.count({
            where: { appId, role: "APP", desiredState: "RUN", ready: true },
        });
        if (running === 0) return undefined;
        const since = confirmedAt ? `since ${formatDateTime(confirmedAt, true)}` : "yet";
        return `This database's Backups haven't been confirmed to hold its newest writes ${since}, so a restore to its latest data would stop it and wait for them. Try again once they catch up, usually within a few minutes. ${until} now.`;
    }

    private async newerBackup({ id, walGeneration }: { id: string; walGeneration: number }) {
        const newer = await dataAccess.client.backupArtifact.findFirst({
            where: {
                walGeneration,
                completedAt: { not: null },
                deletedAt: null,
                run: { policyId: id, status: "COMPLETED" },
            },
            orderBy: { completedAt: "desc" },
            select: { completedAt: true },
        });
        if (!newer?.completedAt) return "take a new Backup and restore the latest data from that one";
        return `restore the latest data from the Backup of ${formatDateTime(newer.completedAt, true)}`;
    }

    private async storageRefusal(
        policy: Parameters<typeof backupStorageService.runCredentials>[0],
        appId: string,
        artifactId: string,
        chain: { objectKey: string | null }[],
    ): Promise<string | undefined> {
        await backupStorageService.runCredentials(policy, "RESTORE", artifactId, appId);
        const keys = chain.flatMap(({ objectKey }) => objectKey ?? []);
        if (await backupStorageService.holds(policy, keys)) return undefined;
        return "Part of this Backup is missing from its storage. Restore from another Backup.";
    }

    /** With `savedVolumePath`, the runner replays the WAL to where the database stopped, read from the copy there. */
    async taskSpec(restore: RestoreRun, volumePath: string, appId: string, savedVolumePath?: string) {
        const chain = await postgresPhysicalChainService.resolve(restore.organizationId, restore.artifactId ?? "");
        const tip = chain.at(-1);
        const policy = await dataAccess.client.backupPolicy.findFirst({
            where: { id: tip?.run.policyId, organizationId: restore.organizationId, kind: "POSTGRES_PHYSICAL" },
        });
        if (!tip?.objectKey || !policy?.appId) throw new ServiceException("This Backup is no longer available.");
        const app = await appService.getExtendedForExecution(policy.appId);
        const includeWal = restore.recoveryMode !== "RECOVERY_POINT";
        return backupRunSpecModel.parse({
            version: 1,
            action: "PHYSICAL_RESTORE",
            engine: "POSTGRESQL",
            organizationId: restore.organizationId,
            computeId: restore.computeId,
            environmentId: restore.targetEnvironmentId,
            policyId: policy.id,
            runId: restore.id,
            artifactId: tip.id,
            objectKey: tip.objectKey,
            recoveryKey: CryptoUtils.decrypt(policy.encryptedRecoveryKey),
            database: backupRunnerDatabase(AppTemplateUtils.getDatabaseModelFromApp(app), policy.databaseVersion),
            volume: { path: volumePath },
            storage: await backupStorageService.runCredentials(policy, "RESTORE", restore.id, appId),
            physicalRestore: {
                artifacts: backupRunnerRestoreArtifacts(chain),
                includeWal,
                walObjectPrefix:
                    includeWal && tip.walGeneration
                        ? walGenerationPrefix(
                              backupPolicyUtils.walPrefix(restore.organizationId, policy.id),
                              tip.walGeneration,
                          )
                        : undefined,
                recoveryTargetTime:
                    restore.recoveryMode === "POINT_IN_TIME" ? restore.recoveryTargetTime?.toISOString() : undefined,
                savedVolumePath,
                ownerUid: POSTGRES_USER.uid,
                ownerGid: POSTGRES_USER.gid,
            },
        });
    }
}

const newest = (times: [Date, ...(Date | undefined)[]]) =>
    times.reduce<Date>((latest, at) => (at && at > latest ? at : latest), times[0]);

function assertReached(target: Date, end: Date, { missing }: Archive) {
    if (target <= end) return;
    const reached = formatDateTime(end, true);
    throw new ServiceException(
        isHole(missing, new Date())
            ? `WAL is missing from this database's archive, so the latest time this Backup restores to is ${reached}. Choose a time up to then, or a newer Backup.`
            : `The latest time this Backup restores to now is ${reached}. Choose a time up to then, or restore the latest data.`,
    );
}

function validateRecoveryTarget(mode: RecoveryMode, targetTime?: Date, completedAt?: Date | null): void {
    if (!["RECOVERY_POINT", "LATEST", "POINT_IN_TIME"].includes(mode))
        throw new ServiceException("Choose a time after this Backup.");
    if (mode !== "POINT_IN_TIME") return;
    if (
        !targetTime ||
        Number.isNaN(targetTime.getTime()) ||
        targetTime > new Date() ||
        targetTime < (completedAt ?? new Date(0))
    )
        throw new ServiceException("Choose a time after this Backup.");
}

const postgresPhysicalRestoreService = new PostgresPhysicalRestoreService();
export default postgresPhysicalRestoreService;

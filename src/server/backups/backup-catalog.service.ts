import type { Prisma, RestoreRun } from "@prisma/client";
import type { AppBackupsApiModel, BackupApiModel, RestoreApiModel } from "@/shared/model/backup-api.model";
import type { BackupPolicyRow, PastRetention } from "@/shared/model/backup-policy-row.model";
import dataAccess from "../adapters/db.client";
import { parseManaged } from "../apps/app-source-ownership.service";
import { nextCronRun } from "../utils/cron.utils";
import { databaseStopped, OLDER_GENERATION, PAUSED_BACKUPS } from "./backup-policy.utils";
import backupRetentionUtils, { BACKUP_USES } from "./backup-retention.utils";

class BackupCatalogService {
    async getAll(organizationId: string) {
        return dataAccess.client.backupPolicy.findMany({
            where: { organizationId, deletedAt: null, appId: { not: null } },
            omit: { encryptedRecoveryKey: true },
            include: {
                app: {
                    select: {
                        id: true,
                        name: true,
                        projectId: true,
                        desiredState: true,
                        project: { select: { name: true } },
                        appVolumes: { select: { server: { select: { lossConfirmedAt: true } } } },
                        stackMemberships: {
                            where: { stack: { configurationMode: "FILE" } },
                            select: { managedFields: true, stack: { select: { name: true } } },
                        },
                    },
                },
                volume: { select: { id: true } },
                storageConnection: { select: { name: true, managed: true } },
                runs: {
                    orderBy: { createdAt: "desc" },
                    take: 50,
                    include: {
                        artifact: {
                            include: {
                                restoreRuns: {
                                    orderBy: { createdAt: "desc" },
                                    take: 5,
                                    include: {
                                        preRestoreSnapshot: { select: { state: true } },
                                        targetApp: { select: { name: true } },
                                    },
                                },
                                verifications: { orderBy: { createdAt: "desc" }, take: 5 },
                                _count: { select: BACKUP_USES },
                            },
                        },
                    },
                },
            },
            orderBy: [{ enabled: "desc" }, { createdAt: "desc" }],
        });
    }

    async getRows(organizationId: string, now = new Date()): Promise<BackupPolicyRow[]> {
        const policies = await this.getAll(organizationId);
        const [replayed, untested] = await Promise.all([restorableUpTo(policies), failedTests(policies)]);
        // By Backup: each belongs to one schedule.
        const pastRetention = new Map(policies.flatMap((policy) => [...pastRetentionOf(policy, now)]));
        return policies.map((policy) => ({
            id: policy.id,
            name: policy.name,
            kind: policy.kind,
            schedule: policy.schedule,
            enabled: policy.enabled,
            retentionMode: policy.retentionMode,
            retentionCount: policy.retentionCount,
            retentionDays: policy.retentionDays,
            keepHourly: policy.keepHourly,
            keepDaily: policy.keepDaily,
            keepWeekly: policy.keepWeekly,
            keepMonthly: policy.keepMonthly,
            keepYearly: policy.keepYearly,
            maxAttempts: policy.maxAttempts,
            appId: policy.app?.id,
            projectId: policy.app?.projectId,
            environmentId: policy.environmentId ?? undefined,
            volumeId: policy.volume?.id,
            fileStack: fileStackOf(policy.kind, policy.app?.stackMemberships[0]),
            appName: policy.app?.name ?? "",
            serverLost: policy.app?.appVolumes.some(({ server }) => !!server?.lossConfirmedAt) ?? false,
            projectName: policy.app?.project.name ?? "",
            databaseEngine: policy.databaseEngine ?? undefined,
            restorableUpTo: replayed.get(policy.id)?.toISOString(),
            storageName: policy.storageConnection.name,
            managedStorage: policy.storageConnection.managed,
            failedTest: untested.get(policy.id),
            databaseStopped: databaseStopped(policy) || undefined,
            nextRunAt:
                policy.enabled && !databaseStopped(policy)
                    ? nextCronRun(policy.schedule, now).toISOString()
                    : undefined,
            runs: policy.runs.map((run) => ({
                id: run.id,
                status: run.status,
                trigger: run.trigger,
                createdAt: run.createdAt.toISOString(),
                finishedAt: run.finishedAt?.toISOString(),
                errorMessage: run.errorMessage,
                attemptCount: run.attemptCount,
                durationMs: run.durationMs ?? undefined,
                artifact:
                    run.artifact && !run.artifact.deletedAt
                        ? {
                              id: run.artifact.id,
                              kind: run.artifact.kind,
                              restoreBlockedReason:
                                  run.artifact.kind.startsWith("POSTGRES_PHYSICAL_") &&
                                  !run.artifact.sourceIdentityFingerprint
                                      ? "This Backup can't be restored. Take a new Backup."
                                      : undefined,
                              latestBlockedReason: latestBlockedReason(policy, run.artifact),
                              sizeBytes: run.artifact.sizeBytes?.toString(),
                              rawSizeBytes: run.artifact.rawSizeBytes?.toString(),
                              completedAt: run.artifact.completedAt?.toISOString(),
                              lastVerifiedAt: run.artifact.lastVerifiedAt?.toISOString(),
                              pastRetention: pastRetention.get(run.artifact.id),
                              restores: run.artifact.restoreRuns.map((restore) => ({
                                  id: restore.id,
                                  status: restore.status,
                                  errorMessage: restore.errorMessage,
                                  createdAt: restore.createdAt.toISOString(),
                                  preRestoreArtifactId: restore.preRestoreArtifactId ?? undefined,
                                  undoable: undoable(restore),
                                  targetAppId: restore.targetAppId ?? undefined,
                                  newDatabaseName: restore.intoNewDatabase
                                      ? (restore.targetApp?.name ?? "Deleted database")
                                      : undefined,
                                  recoveredAt: restore.recoveredAt?.toISOString(),
                                  completeUntil: restore.completeUntil?.toISOString(),
                                  recoveredTo: recoveredTo(restore),
                              })),
                              verifications: run.artifact.verifications.map((verification) => ({
                                  id: verification.id,
                                  status: verification.status,
                                  createdAt: verification.createdAt.toISOString(),
                                  durationMs: verification.durationMs ?? undefined,
                                  restoredSizeBytes: verification.restoredSizeBytes?.toString(),
                                  tableCount: verification.tableCount ?? undefined,
                                  schemaCount: verification.schemaCount ?? undefined,
                                  fileCount: verification.fileCount ?? undefined,
                                  restoreVerified: verification.restoreVerified,
                                  recoveredAt: verification.recoveredAt?.toISOString(),
                                  errorMessage: verification.errorMessage ?? undefined,
                              })),
                          }
                        : undefined,
            })),
        }));
    }
}

/**
 * The Backups shown that the schedule's rule alone would delete, with what keeps each, decided as
 * `backup-retention.service.ts` `enforce` decides. The Backups older than the runs loaded change none of them.
 */
function pastRetentionOf(policy: Awaited<ReturnType<BackupCatalogService["getAll"]>>[number], now: Date) {
    if (!backupRetentionUtils.enforces(policy)) return new Map<string, PastRetention>();
    const artifacts = policy.runs.flatMap(({ status, artifact }) =>
        status === "COMPLETED" && artifact && !artifact.deletedAt && artifact.completedAt ? [artifact] : [],
    );
    const inUse = artifacts.filter((artifact) => backupRetentionUtils.inUse(artifact)).map(({ id }) => id);
    return backupRetentionUtils.pastRetention(policy, artifacts, inUse, now);
}

/** While the copy saved first is kept; a restore that failed has something to undo only when it left the database empty. */
function undoable(
    restore: Pick<RestoreRun, "status" | "databaseEmptied" | "preRestoreArtifactId"> & {
        preRestoreSnapshot: { state: string } | null;
    },
) {
    if (restore.status !== "COMPLETED" && !restore.databaseEmptied) return false;
    return !!restore.preRestoreArtifactId || restore.preRestoreSnapshot?.state === "READY";
}

/**
 * A Continuous PostgreSQL schedule's: the time until which a passed Test restore of a Backup still kept held every
 * commit. The scheduled Test restore of the newest Backup moves it on, also while the database commits nothing.
 */
async function restorableUpTo(policies: { id: string; kind: string }[]): Promise<Map<string, Date>> {
    const continuous = policies.filter(({ kind }) => kind === "POSTGRES_PHYSICAL");
    const tests = await Promise.all(
        continuous.map(({ id }) =>
            dataAccess.client.backupVerification.findFirst({
                where: {
                    status: "COMPLETED",
                    restoreVerified: true,
                    completeUntil: { not: null },
                    artifact: { deletedAt: null, run: { policyId: id } },
                },
                orderBy: { completeUntil: "desc" },
                select: { completeUntil: true },
            }),
        ),
    );
    return new Map(
        continuous.flatMap(({ id }, index) => {
            const completeUntil = tests[index]?.completeUntil;
            return completeUntil ? [[id, completeUntil] as const] : [];
        }),
    );
}

/**
 * By schedule, the latest Test restore where it failed, as the Backup failed Alert judges it
 * (alert-detection.service.ts `checkBackups`): turning tests off ends the failure.
 */
async function failedTests(policies: { id: string; verificationMode: string }[]) {
    const testing = policies.filter(({ verificationMode }) => verificationMode !== "MANUAL").map(({ id }) => id);
    const finished = { status: { in: ["COMPLETED", "FAILED"] } };
    const tested = await dataAccess.client.backupRun.findMany({
        where: {
            policyId: { in: testing },
            status: "COMPLETED",
            artifact: { verifications: { some: finished } },
        },
        orderBy: { createdAt: "desc" },
        distinct: ["policyId"],
        select: {
            policyId: true,
            artifact: {
                select: {
                    verifications: {
                        where: finished,
                        orderBy: { createdAt: "desc" },
                        take: 1,
                        select: { status: true, createdAt: true, errorMessage: true },
                    },
                },
            },
        },
    });
    return new Map(
        tested.flatMap(({ policyId, artifact }) => {
            const test = artifact?.verifications[0];
            return test?.status === "FAILED"
                ? [[policyId, { at: test.createdAt.toISOString(), errorMessage: test.errorMessage }] as const]
                : [];
        }),
    );
}

/** Said before someone confirms a restore to the latest data that would be refused. */
function latestBlockedReason(
    policy: { enabled: boolean; walGeneration: number },
    artifact: { kind: string; walGeneration: number | null },
) {
    if (!artifact.kind.startsWith("POSTGRES_PHYSICAL_")) return undefined;
    if (artifact.walGeneration !== policy.walGeneration) return OLDER_GENERATION;
    return policy.enabled ? undefined : PAUSED_BACKUPS;
}

/** A restore to the latest data that replayed WAL reached where it stopped the database, or the archive's usable end. */
function recoveredTo(restore: Pick<RestoreRun, "recoveryMode" | "recoveredLsn" | "stoppedLsn">) {
    if (restore.recoveryMode !== "LATEST" || !restore.recoveredLsn) return undefined;
    return restore.stoppedLsn ? ("STOP" as const) : ("ARCHIVE" as const);
}

/** Volume schedules are never in it. */
function fileStackOf(kind: string, membership: { managedFields: string; stack: { name: string } } | undefined) {
    if (kind === "VOLUME" || !membership) return undefined;
    return parseManaged(membership.managedFields).includes("backupPolicy") ? membership.stack.name : undefined;
}

const apiRunSelect = {
    id: true,
    status: true,
    trigger: true,
    createdAt: true,
    finishedAt: true,
    errorMessage: true,
    policy: { select: { name: true } },
    artifact: {
        select: {
            sizeBytes: true,
            verifications: {
                where: { status: { in: ["COMPLETED", "FAILED"] } },
                orderBy: { createdAt: "desc" },
                take: 1,
                select: { status: true },
            },
        },
    },
} satisfies Prisma.BackupRunSelect;

function apiBackup(run: Prisma.BackupRunGetPayload<{ select: typeof apiRunSelect }>): BackupApiModel {
    const verification = run.artifact?.verifications[0];
    const size = run.artifact?.sizeBytes;
    return {
        id: run.id,
        schedule: run.policy.name,
        status: run.status as BackupApiModel["status"],
        trigger: run.trigger,
        createdAt: run.createdAt,
        finishedAt: run.finishedAt,
        sizeBytes: size === null || size === undefined ? null : Number(size),
        verified: verification ? verification.status === "COMPLETED" : null,
        error: run.errorMessage,
    };
}

class AppBackupsService {
    async list(organizationId: string, appId: string): Promise<AppBackupsApiModel> {
        const schedule = { organizationId, appId, deletedAt: null };
        const [schedules, runs] = await Promise.all([
            dataAccess.client.backupPolicy.findMany({
                where: schedule,
                orderBy: { createdAt: "asc" },
                select: {
                    id: true,
                    name: true,
                    kind: true,
                    schedule: true,
                    enabled: true,
                    app: { select: { desiredState: true } },
                    storageConnection: { select: { name: true } },
                },
            }),
            dataAccess.client.backupRun.findMany({
                // Retention deletes old Backups' data; those are no longer Backups to restore.
                where: { policy: schedule, NOT: { artifact: { is: { deletedAt: { not: null } } } } },
                orderBy: { createdAt: "desc" },
                take: 20,
                select: apiRunSelect,
            }),
        ]);
        const replayed = await restorableUpTo(schedules);
        return {
            schedules: schedules.map(({ id, storageConnection, app, kind, ...rest }) => ({
                databaseStopped: databaseStopped({ kind, app }) || undefined,
                ...rest,
                kind: kind as AppBackupsApiModel["schedules"][number]["kind"],
                storage: storageConnection.name,
                restorableUpTo: replayed.get(id) ?? null,
            })),
            backups: runs.map(apiBackup),
        };
    }

    async get(organizationId: string, appId: string, backupId: string): Promise<BackupApiModel | undefined> {
        const run = await dataAccess.client.backupRun.findFirst({
            where: { id: backupId, organizationId, policy: { appId } },
            select: apiRunSelect,
        });
        return run ? apiBackup(run) : undefined;
    }

    async restoreSource(organizationId: string, appId: string, backupId: string): Promise<string | undefined> {
        const run = await dataAccess.client.backupRun.findFirst({
            where: { id: backupId, organizationId, policy: { appId } },
            select: { artifact: { select: { id: true } } },
        });
        return run?.artifact?.id;
    }

    async getRestore(organizationId: string, appId: string, restoreId: string): Promise<RestoreApiModel | undefined> {
        const restore = await dataAccess.client.restoreRun.findFirst({
            where: { id: restoreId, organizationId, targetAppId: appId, artifactId: { not: null } },
            select: {
                id: true,
                status: true,
                preRestoreBackupRunId: true,
                createdAt: true,
                finishedAt: true,
                recoveredAt: true,
                completeUntil: true,
                recoveredLsn: true,
                stoppedLsn: true,
                recoveryMode: true,
                errorMessage: true,
                artifact: { select: { runId: true } },
            },
        });
        if (!restore?.artifact) return undefined;
        return {
            id: restore.id,
            backupId: restore.artifact.runId,
            status: restore.status as RestoreApiModel["status"],
            safetyBackupId: restore.preRestoreBackupRunId,
            createdAt: restore.createdAt,
            finishedAt: restore.finishedAt,
            recoveredAt: restore.recoveredAt,
            completeUntil: restore.completeUntil,
            recoveredLsn: restore.recoveredLsn,
            recoveredTo: recoveredTo(restore) ?? null,
            error: restore.errorMessage,
        };
    }
}

export const appBackupsService = new AppBackupsService();

const backupCatalogService = new BackupCatalogService();
export default backupCatalogService;

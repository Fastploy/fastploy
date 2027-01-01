import { randomBytes } from "node:crypto";
import type { BackupPolicy, ObjectStorageConnection, Prisma } from "@prisma/client";
import { CronExpressionParser } from "cron-parser";
import {
    type BackupPolicyEditModel,
    DATABASE_BACKUP_APP_TYPES,
    walUploadModel,
} from "@/shared/model/backup-policy-edit.model";
import { ServiceException } from "@/shared/model/service.exception.model";
import { mapConcurrent } from "@/shared/utils/concurrency.utils";
import dataAccess from "../adapters/db.client";
import { AppTemplateUtils } from "../apps/app-template.utils";
import fastployBackupsService from "../connections/fastploy-backups.service";
import appDeploymentService from "../deployments/app-deployment.service";
import { backupSchedulesSignal } from "../signals/backup-schedules.signal";
import { nextCronRun } from "../utils/cron.utils";
import { CryptoUtils } from "../utils/crypto.utils";
import { EnvVarUtils } from "../utils/env-var.utils";
import backupPolicyUtils, {
    CONTINUOUS_POSTGRES_MAJORS,
    DEFAULT_CONTINUOUS_BACKUP,
    DEFAULT_DATABASE_BACKUP,
    DEFAULT_VOLUME_BACKUP,
    databaseStopped,
} from "./backup-policy.utils";
import backupPolicyRemovalService from "./backup-policy-removal.service";
import postgresWalStreamService from "./postgres-wal-stream.service";

/** An enabled database Backup schedule of the App, which backs its data up so its Volume needs no Volume Backup. */
const DATABASE_BACKED_UP = {
    appType: { in: [...DATABASE_BACKUP_APP_TYPES] },
    backupPolicies: { some: { kind: { not: "VOLUME" }, enabled: true, deletedAt: null } },
} satisfies Prisma.AppWhereInput;

/** A database that has or had a database Backup schedule: turning it off or deleting it was a person's choice. */
const HAD_DATABASE_SCHEDULE = {
    appType: { in: [...DATABASE_BACKUP_APP_TYPES] },
    backupPolicies: { some: { kind: { not: "VOLUME" } } },
} satisfies Prisma.AppWhereInput;

const DAILY_CONTINUOUS_CAN_JOIN = {
    kind: "DATABASE_LOGICAL",
    enabled: true,
    deletedAt: null,
    OR: CONTINUOUS_POSTGRES_MAJORS.map((major) => ({ databaseVersion: { startsWith: String(major) } })),
} satisfies Prisma.BackupPolicyWhereInput;

/**
 * A Production PostgreSQL database that is backed up daily and never had a continuous schedule. One whose settings
 * don't bound the WAL it keeps for its stream gets none: while the storage is away, that WAL would fill its Volume.
 */
const CONTINUOUS_BY_DEFAULT = {
    appType: "POSTGRES",
    environment: { type: "PRODUCTION" },
    previewSourceAppId: null,
    deletionStatus: null,
    AND: ["summarize_wal=on", "max_slot_wal_keep_size="].map((setting) => ({ startCommand: { contains: setting } })),
    backupPolicies: { some: DAILY_CONTINUOUS_CAN_JOIN, none: { kind: "POSTGRES_PHYSICAL" } },
} satisfies Prisma.AppWhereInput;

/**
 * An App made for a pull request and deleted with it: one App's preview, which runs in a persistent Environment, or an
 * App of an Environment Preview. Its Volumes get no Backup of their own, since their data is the pull request's.
 */
const PREVIEW = {
    OR: [{ previewSourceAppId: { not: null } }, { environment: { type: "PREVIEW" } }],
} satisfies Prisma.AppWhereInput;

/** A schedule with a Backup a person asked for, or one a restore saved, that is under way or kept. */
const HAS_REQUESTED_BACKUP = {
    runs: {
        some: {
            trigger: "MANUAL",
            OR: [{ status: { in: ["PENDING", "RUNNING"] } }, { artifact: { deletedAt: null } }],
        },
    },
} satisfies Prisma.BackupPolicyWhereInput;

type BackupPolicyApp = Prisma.AppGetPayload<{ include: { appVolumes: true; appPorts: true; environment: true } }>;
type BackupPolicyContext = {
    app: BackupPolicyApp;
    storage: ObjectStorageConnection;
    existing?: BackupPolicy;
};

class BackupPolicyService {
    async getAll(organizationId: string): Promise<BackupPolicy[]> {
        return dataAccess.client.backupPolicy.findMany({
            where: { organizationId, deletedAt: null },
            orderBy: [{ enabled: "desc" }, { createdAt: "desc" }],
        });
    }

    /** Each with its latest Backup and, while it is enabled, when its next one runs. */
    async getForApp(organizationId: string, app: { id: string; desiredState: string }, now = new Date()) {
        const policies = await dataAccess.client.backupPolicy.findMany({
            where: { organizationId, appId: app.id, deletedAt: null },
            omit: {
                encryptedRecoveryKey: true,
                walGeneration: true,
                walGenerationAt: true,
                byDefault: true,
                storageClearedAt: true,
                storageProblem: true,
            },
            include: {
                runs: {
                    orderBy: { createdAt: "desc" },
                    take: 1,
                    select: { status: true, createdAt: true, finishedAt: true },
                },
            },
            orderBy: [{ enabled: "desc" }, { createdAt: "desc" }],
        });
        return policies.map(({ runs, ...policy }) => {
            const stopped = databaseStopped({ kind: policy.kind, app });
            return {
                ...policy,
                ...(stopped ? { databaseStopped: true } : {}),
                lastRun: runs.at(0) ?? null,
                nextRunAt: policy.enabled && !stopped ? nextCronRun(policy.schedule, now) : null,
            };
        });
    }

    /**
     * The enabled schedules of each App, each with when its last Backup finished, as the canvas tells whether a
     * database is backed up.
     */
    async getLastBackups(organizationId: string, appIds: string[]) {
        if (appIds.length === 0) return [];
        const policies = await dataAccess.client.backupPolicy.findMany({
            where: { organizationId, appId: { in: appIds }, enabled: true, deletedAt: null },
            select: {
                appId: true,
                volumeId: true,
                kind: true,
                schedule: true,
                retentionMode: true,
                retentionCount: true,
                retentionDays: true,
                keepHourly: true,
                keepDaily: true,
                keepWeekly: true,
                keepMonthly: true,
                keepYearly: true,
                runs: {
                    // Descending order puts a missing finish first: only finished runs count.
                    where: { status: "COMPLETED", finishedAt: { not: null } },
                    orderBy: { finishedAt: "desc" },
                    take: 1,
                    select: { finishedAt: true },
                },
            },
        });
        return policies.flatMap(({ appId, runs, ...policy }) =>
            appId ? [{ ...policy, appId, lastBackupAt: runs.at(0)?.finishedAt ?? null }] : [],
        );
    }

    async getById(organizationId: string, id: string) {
        return dataAccess.client.backupPolicy.findFirst({
            where: { id, organizationId, deletedAt: null },
            include: {
                app: { include: { appPorts: true, environment: { include: { compute: true } }, project: true } },
                volume: true,
                storageConnection: true,
            },
        });
    }

    /**
     * For Apps just created or given a Volume, so their schedules are there at once. A failure is logged, and the
     * worker's check every few minutes retries it.
     */
    async backUpNewApps(organizationId: string, appIds: string[]): Promise<void> {
        for (const appId of appIds)
            await this.backUpByDefault(organizationId, appId).catch((error: unknown) =>
                console.warn(`[Backups] No default backups yet for App ${appId}:`, error),
            );
    }

    /** Its database Backups first, so a database they cover gets no Volume Backup. */
    async backUpByDefault(organizationId: string, appId: string): Promise<void> {
        await this.backUpDatabaseByDefault(organizationId, appId);
        await this.backUpContinuouslyByDefault(organizationId, appId);
        await this.backUpVolumesByDefault(organizationId, appId);
    }

    private async backUpVolumesByDefault(organizationId: string, appId: string): Promise<void> {
        const volumes = await dataAccess.client.appVolume.findMany({
            where: { appId, sharedVolumeId: null, backupPolicies: { none: {} }, app: { project: { organizationId } } },
            select: { id: true },
        });
        for (const { id } of volumes) await this.backUpVolumeByDefault(organizationId, id);
    }

    /**
     * A daily database Backup, unless it has or had a database Backup schedule: turning it off or deleting it was a
     * person's choice. A fastploy.yaml sets its databases' daily Backups itself.
     */
    private async backUpDatabaseByDefault(organizationId: string, appId: string): Promise<void> {
        const app = await dataAccess.client.app.findFirst({
            where: {
                id: appId,
                project: { organizationId },
                environment: { type: "PRODUCTION" },
                stackMemberships: { none: { stack: { configurationMode: "FILE" } } },
                appType: { in: [...DATABASE_BACKUP_APP_TYPES] },
                NOT: HAD_DATABASE_SCHEDULE,
            },
            select: { name: true },
        });
        if (!app) return;
        const storage = await fastployBackupsService.ensure(organizationId);
        if (!storage) return;
        await this.save(organizationId, {
            appId,
            storageConnectionId: storage.id,
            name: `${app.name} backups`,
            kind: "DATABASE_LOGICAL",
            schedule: DEFAULT_DATABASE_BACKUP.schedule,
            enabled: true,
            retentionMode: "COUNT",
            retentionCount: DEFAULT_DATABASE_BACKUP.retentionCount,
        });
    }

    /**
     * Beside its daily Backups and in their storage, so a lost Server costs a minute of writes instead of a day. The
     * worker's next pass starts its stream, as a database that was just created runs nowhere yet.
     */
    private async backUpContinuouslyByDefault(organizationId: string, appId: string): Promise<void> {
        const app = await dataAccess.client.app.findFirst({
            where: { id: appId, project: { organizationId }, ...CONTINUOUS_BY_DEFAULT },
            select: {
                name: true,
                backupPolicies: {
                    where: DAILY_CONTINUOUS_CAN_JOIN,
                    orderBy: { createdAt: "desc" },
                    take: 1,
                    select: { storageConnectionId: true },
                },
            },
        });
        const daily = app?.backupPolicies[0];
        if (!daily) return;
        await this.save(
            organizationId,
            {
                appId,
                storageConnectionId: daily.storageConnectionId,
                name: `${app.name} continuous backups`,
                kind: "POSTGRES_PHYSICAL",
                schedule: DEFAULT_CONTINUOUS_BACKUP.schedule,
                enabled: true,
                verificationMode: "SCHEDULED",
                verificationSchedule: DEFAULT_CONTINUOUS_BACKUP.testRestoreSchedule,
                retentionMode: "TIME",
                retentionDays: DEFAULT_CONTINUOUS_BACKUP.retentionDays,
            },
            { startStream: false },
        );
    }

    /**
     * A Volume has no copy on another Server, so a Backup is what brings it back after a Server loss. A database's
     * Volume gets none once the database had a database Backup schedule, also after a person turned that off, and a
     * preview's gets none at all.
     */
    async backUpVolumeByDefault(organizationId: string, volumeId: string): Promise<void> {
        const volume = await dataAccess.client.appVolume.findFirst({
            where: {
                id: volumeId,
                sharedVolumeId: null,
                app: { project: { organizationId }, NOT: [HAD_DATABASE_SCHEDULE, PREVIEW] },
            },
            select: {
                appId: true,
                containerMountPath: true,
                app: { select: { name: true } },
                _count: { select: { backupPolicies: true } },
            },
        });
        if (!volume || volume._count.backupPolicies > 0) return;
        const storage = await fastployBackupsService.ensure(organizationId);
        if (!storage) return;
        const saved = await this.save(organizationId, {
            appId: volume.appId,
            volumeId,
            storageConnectionId: storage.id,
            name: `${volume.app.name} ${volume.containerMountPath} backups`,
            kind: "VOLUME",
            schedule: DEFAULT_VOLUME_BACKUP.schedule,
            enabled: true,
            retentionMode: "TIME",
            retentionDays: DEFAULT_VOLUME_BACKUP.retentionDays,
        });
        await dataAccess.client.backupPolicy.update({ where: { id: saved.id }, data: { byDefault: true } });
    }

    /** One a person made or saved stays; one a restore still reads goes on a worker pass after the restore. */
    private async removeVolumeDefaults(
        app: Prisma.AppWhereInput,
        except?: Prisma.BackupPolicyWhereInput,
    ): Promise<number> {
        return backupPolicyRemovalService
            .remove({ kind: "VOLUME", byDefault: true, app, NOT: except })
            .catch((error: unknown) => {
                console.warn("[Backups] A default Volume Backup schedule that is not needed stays for now.", error);
                return 0;
            });
    }

    /**
     * One a person took a Backup with is turned off instead, so that Backup stays until they delete it or the preview
     * goes; the schedule follows it.
     */
    private async removePreviewDefaults(): Promise<number> {
        const turnedOff = await dataAccess.client.backupPolicy.updateMany({
            where: {
                kind: "VOLUME",
                byDefault: true,
                enabled: true,
                deletedAt: null,
                app: PREVIEW,
                ...HAS_REQUESTED_BACKUP,
            },
            data: { enabled: false },
        });
        return turnedOff.count + (await this.removeVolumeDefaults(PREVIEW, HAS_REQUESTED_BACKUP));
    }

    /** A deleted schedule counts as one, so a database or Volume whose schedule a person deleted stays without. */
    async backUpMissingDefaults(): Promise<void> {
        if (!fastployBackupsService.available()) return;
        // Apart, so a restore that still reads one kind does not hold back the other.
        const removed = [await this.removeVolumeDefaults(DATABASE_BACKED_UP), await this.removePreviewDefaults()];
        if (removed.some((count) => count > 0)) await backupSchedulesSignal.publish({});
        const volumes = await dataAccess.client.appVolume.findMany({
            where: {
                sharedVolumeId: null,
                backupPolicies: { none: {} },
                app: { deletionStatus: null, NOT: [HAD_DATABASE_SCHEDULE, PREVIEW] },
            },
            select: { id: true, app: { select: { name: true, project: { select: { organizationId: true } } } } },
        });
        await mapConcurrent(volumes, 4, (volume) =>
            this.backUpVolumeByDefault(volume.app.project.organizationId, volume.id).catch((error) =>
                console.warn(`[Backups] No default Volume Backups for ${volume.app.name} (${volume.id}):`, error),
            ),
        );
        const apps = await dataAccess.client.app.findMany({
            where: {
                OR: [
                    {
                        appType: { in: [...DATABASE_BACKUP_APP_TYPES] },
                        environment: { type: "PRODUCTION" },
                        deletionStatus: null,
                        backupPolicies: { none: { kind: { not: "VOLUME" } } },
                        stackMemberships: { none: { stack: { configurationMode: "FILE" } } },
                    },
                    CONTINUOUS_BY_DEFAULT,
                ],
            },
            select: { id: true, name: true, project: { select: { organizationId: true } } },
        });
        await mapConcurrent(apps, 4, (app) =>
            this.backUpByDefault(app.project.organizationId, app.id).catch((error) =>
                console.warn(`[Backups] No default backups for ${app.name} (${app.id}):`, error),
            ),
        );
    }

    /** Without `startStream`, the worker's next pass starts a continuous schedule's stream. */
    async save(
        organizationId: string,
        input: BackupPolicyEditModel,
        { startStream = true } = {},
    ): Promise<BackupPolicy> {
        this.validateSchedule(input.schedule);
        if (input.verificationMode === "SCHEDULED" && input.verificationSchedule) {
            this.validateSchedule(input.verificationSchedule);
        }
        const encryptedRecoveryKey = input.id ? undefined : CryptoUtils.encrypt(randomBytes(32).toString("base64url"));
        return appDeploymentService.withMutableApp(input.appId, async () => {
            const saved = await dataAccess.client.$transaction((client) =>
                this.persist(client, organizationId, input, encryptedRecoveryKey),
            );
            if (saved.kind === "POSTGRES_PHYSICAL") {
                if (saved.enabled && startStream) await this.startStreaming(saved.id);
                else if (!saved.enabled && input.id) await this.stopStreaming(saved.id, input.appId);
            }
            if (saved.enabled && saved.kind !== "VOLUME")
                await this.removeVolumeDefaults({ id: input.appId, ...DATABASE_BACKED_UP });
            await backupSchedulesSignal.publish({});
            return saved;
        });
    }

    async setEnabled(organizationId: string, id: string, enabled: boolean): Promise<void> {
        const target = await this.findMutationTarget(organizationId, id);
        return appDeploymentService.withMutableApp(target.appId, async () => {
            if (enabled) await this.assertMayTurnOn(organizationId, id, target.appId);
            const result = await dataAccess.client.backupPolicy.updateMany({
                where: { id, organizationId, appId: target.appId, deletedAt: null },
                data: { enabled, byDefault: false },
            });
            if (result.count !== 1) throw new ServiceException("Backup schedule not found.");
            if (target.kind === "POSTGRES_PHYSICAL") {
                if (enabled) await this.startStreaming(id);
                else await this.stopStreaming(id, target.appId);
            }
            if (enabled && target.kind !== "VOLUME")
                await this.removeVolumeDefaults({ id: target.appId, ...DATABASE_BACKED_UP });
            await backupSchedulesSignal.publish({});
        });
    }

    private async assertMayTurnOn(organizationId: string, id: string, appId: string) {
        const policy = await dataAccess.client.backupPolicy.findFirst({
            where: { id, organizationId, appId, deletedAt: null },
            include: { app: { include: { appPorts: true } } },
        });
        if (!policy) throw new ServiceException("Backup schedule not found.");
        if (policy.kind === "VOLUME") return;
        if (!policy.app) throw new ServiceException("App not found.");
        const source = backupPolicyUtils.databaseSource(policy.app.appType, policy.app.containerImageSource);
        if (source.engine !== policy.databaseEngine || source.version !== policy.databaseVersion) {
            throw new ServiceException("The database image changed. Save this schedule again, then turn it on.");
        }
        AppTemplateUtils.getDatabaseModelFromApp({
            ...policy.app,
            variables: EnvVarUtils.decrypt(policy.app.encryptedVariables),
        });
    }

    private async startStreaming(id: string): Promise<void> {
        try {
            await postgresWalStreamService.reconcile(id);
        } catch (error) {
            await dataAccess.client.backupPolicy.update({ where: { id }, data: { enabled: false } });
            throw error;
        }
    }

    /**
     * After the schedule was turned off or deleted, so nothing starts its stream again. What fails here, as while the
     * database does not run, the worker's passes do (`tidy`, `dropLeftSlots`).
     */
    private async stopStreaming(id: string, appId: string): Promise<void> {
        try {
            await postgresWalStreamService.remove(id);
            await postgresWalStreamService.dropLeftSlotsOf(appId);
        } catch (error) {
            console.warn("[Backups] A schedule's WAL stream or replication slot is left to the worker.", { id, error });
        }
    }

    async delete(organizationId: string, id: string): Promise<void> {
        const target = await this.findMutationTarget(organizationId, id);
        return appDeploymentService.withMutableApp(target.appId, async () => {
            const removed = await backupPolicyRemovalService.remove({ id, organizationId, appId: target.appId });
            if (removed !== 1) throw new ServiceException("Backup schedule not found.");
            // Only Continuous PostgreSQL runs something on the Compute; a database or Volume schedule is just a row.
            if (target.kind === "POSTGRES_PHYSICAL") await this.stopStreaming(id, target.appId);
            await backupSchedulesSignal.publish({});
        });
    }

    private async findMutationTarget(organizationId: string, id: string): Promise<{ appId: string; kind: string }> {
        const target = await dataAccess.client.backupPolicy.findFirst({
            where: { id, organizationId, deletedAt: null, appId: { not: null } },
            select: { appId: true, kind: true },
        });
        if (!target?.appId) throw new ServiceException("Backup schedule not found.");
        return { appId: target.appId, kind: target.kind };
    }

    private validateSchedule(schedule: string): void {
        try {
            CronExpressionParser.parse(schedule);
        } catch {
            throw new ServiceException("Enter a valid Backup schedule.");
        }
    }

    private async persist(
        client: Prisma.TransactionClient,
        organizationId: string,
        input: BackupPolicyEditModel,
        encryptedRecoveryKey?: string,
    ): Promise<BackupPolicy> {
        const context = await this.loadContext(client, organizationId, input);
        this.validateContext(context, input);
        const data = this.policyData(organizationId, input, context, encryptedRecoveryKey);
        return input.id
            ? client.backupPolicy.update({ where: { id: input.id }, data })
            : client.backupPolicy.create({ data });
    }

    private async loadContext(
        client: Prisma.TransactionClient,
        organizationId: string,
        input: BackupPolicyEditModel,
    ): Promise<BackupPolicyContext> {
        const [app, storage, existing] = await Promise.all([
            client.app.findFirst({
                where: { id: input.appId, project: { organizationId } },
                include: { appVolumes: true, appPorts: true, environment: true },
            }),
            client.objectStorageConnection.findFirst({
                where: { id: input.storageConnectionId, organizationId, deletedAt: null },
            }),
            input.id
                ? client.backupPolicy.findFirst({ where: { id: input.id, organizationId, deletedAt: null } })
                : undefined,
        ]);
        if (!app) throw new ServiceException("App not found.");
        if (!storage) throw new ServiceException("Storage Connection not found.");
        return { app, storage, existing: existing ?? undefined };
    }

    private validateContext(context: BackupPolicyContext, input: BackupPolicyEditModel): void {
        const { app, storage, existing } = context;
        this.validateExisting(input, existing);
        backupPolicyUtils.assertMayHoldStorageKey(storage, app);
        const source =
            input.kind === "VOLUME"
                ? undefined
                : backupPolicyUtils.databaseSource(app.appType, app.containerImageSource);
        backupPolicyUtils.assertKindSupported(input.kind, source?.engine, source?.version);
        if (input.kind !== "VOLUME")
            AppTemplateUtils.getDatabaseModelFromApp({
                ...app,
                variables: EnvVarUtils.decrypt(app.encryptedVariables),
            });
        this.validateVolume(input, app);
    }

    private validateExisting(input: BackupPolicyEditModel, existing?: BackupPolicy): void {
        if ((input.id && !existing) || (existing && (existing.appId !== input.appId || existing.kind !== input.kind))) {
            throw new ServiceException("Backup schedule not found.");
        }
        if (existing && existing.storageConnectionId !== input.storageConnectionId) {
            throw new ServiceException(
                "A Backup schedule's Storage Connection cannot change. Create a new schedule for the new destination.",
            );
        }
    }

    private validateVolume(input: BackupPolicyEditModel, app: BackupPolicyApp): void {
        const volume = input.volumeId ? app.appVolumes.find((item) => item.id === input.volumeId) : undefined;
        if (input.kind === "VOLUME" && !volume) throw new ServiceException("Volume not found for this App.");
    }

    private policyData(
        organizationId: string,
        input: BackupPolicyEditModel,
        context: BackupPolicyContext,
        encryptedRecoveryKey?: string,
    ): Prisma.BackupPolicyUncheckedCreateInput {
        const { app, storage, existing } = context;
        const source =
            input.kind === "VOLUME"
                ? undefined
                : backupPolicyUtils.databaseSource(app.appType, app.containerImageSource);
        return {
            organizationId,
            computeId: app.environment.computeId,
            environmentId: app.environmentId,
            appId: app.id,
            volumeId: input.kind === "VOLUME" ? input.volumeId : null,
            storageConnectionId: storage.id,
            name: input.name,
            kind: input.kind,
            databaseEngine: source?.engine,
            databaseVersion: source?.version,
            schedule: input.schedule,
            enabled: input.enabled,
            maxAttempts: input.maxAttempts ?? 3,
            walUpload: input.walUpload ?? existing?.walUpload ?? walUploadModel.enum.EVERY_MINUTE,
            ...this.verificationData(input),
            ...this.retentionData(input),
            encryptedRecoveryKey: encryptedRecoveryKey ?? existing?.encryptedRecoveryKey ?? "",
            byDefault: false,
        };
    }

    private verificationData(input: BackupPolicyEditModel) {
        if (input.verificationMode) {
            return {
                verificationMode: input.verificationMode,
                verificationSchedule: input.verificationMode === "SCHEDULED" ? input.verificationSchedule : null,
            };
        }
        return input.kind === "VOLUME"
            ? {
                  verificationMode: "SCHEDULED" as const,
                  verificationSchedule: DEFAULT_VOLUME_BACKUP.testRestoreSchedule,
              }
            : { verificationMode: "AFTER_BACKUP" as const, verificationSchedule: null };
    }

    private retentionData(input: BackupPolicyEditModel) {
        const gfs = input.retentionMode === "GFS";
        return {
            retentionMode: input.retentionMode,
            retentionCount: input.retentionMode === "COUNT" ? input.retentionCount : null,
            retentionDays: input.retentionMode === "TIME" ? input.retentionDays : null,
            keepHourly: gfs ? input.keepHourly : null,
            keepDaily: gfs ? input.keepDaily : null,
            keepWeekly: gfs ? input.keepWeekly : null,
            keepMonthly: gfs ? input.keepMonthly : null,
            keepYearly: gfs ? input.keepYearly : null,
        };
    }
}

const backupPolicyService = new BackupPolicyService();
export default backupPolicyService;

import { randomBytes } from "node:crypto";
import type { BackupPolicy, ObjectStorageConnection, Prisma } from "@prisma/client";
import { CronExpressionParser } from "cron-parser";
import { type BackupPolicyEditModel, DATABASE_BACKUP_APP_TYPES } from "@/shared/model/backup-policy-edit.model";
import { ServiceException } from "@/shared/model/service.exception.model";
import { mapConcurrent } from "@/shared/utils/concurrency.utils";
import dataAccess from "../adapters/db.client";
import { AppTemplateUtils } from "../apps/app-template.utils";
import fastployBackupsService from "../connections/fastploy-backups.service";
import appDeploymentService from "../deployments/app-deployment.service";
import { backupSchedulesSignal } from "../signals/backup-schedules.signal";
import { CryptoUtils } from "../utils/crypto.utils";
import { EnvVarUtils } from "../utils/env-var.utils";
import backupPolicyUtils, { DEFAULT_DATABASE_BACKUP, DEFAULT_VOLUME_BACKUP } from "./backup-policy.utils";
import postgresWalStreamService from "./postgres-wal-stream.service";

/** An enabled database Backup schedule of the App, which backs its data up so its Volume needs no Volume Backup. */
const DATABASE_BACKED_UP = {
    appType: { in: [...DATABASE_BACKUP_APP_TYPES] },
    backupPolicies: { some: { kind: { not: "VOLUME" }, enabled: true, deletedAt: null } },
} satisfies Prisma.AppWhereInput;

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

    async getForApp(organizationId: string, appId: string) {
        return dataAccess.client.backupPolicy.findMany({
            where: { organizationId, appId, deletedAt: null },
            omit: { encryptedRecoveryKey: true, walGeneration: true, walGenerationAt: true, byDefault: true },
            include: { storageConnection: { select: { name: true, managed: true } } },
            orderBy: [{ enabled: "desc" }, { createdAt: "desc" }],
        });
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
     * A PostgreSQL database also gets Continuous Backups, unless it ever had them. A fastploy.yaml sets its databases'
     * Backups itself.
     */
    private async backUpDatabaseByDefault(organizationId: string, appId: string): Promise<void> {
        const app = await dataAccess.client.app.findFirst({
            where: {
                id: appId,
                project: { organizationId },
                environment: { type: "PRODUCTION" },
                stackMemberships: { none: { stack: { configurationMode: "FILE" } } },
            },
            select: {
                name: true,
                appType: true,
                containerImageSource: true,
                _count: { select: { backupPolicies: { where: { kind: { not: "VOLUME" } } } } },
            },
        });
        if (!app || !DATABASE_BACKUP_APP_TYPES.includes(app.appType)) return;
        const schedules = app._count.backupPolicies;
        const continuous =
            app.appType === "POSTGRES" && supportsContinuous(app) && !(await this.everContinuous(appId, schedules));
        if (schedules > 0 && !continuous) return;
        const storage = await fastployBackupsService.ensure(organizationId);
        if (!storage) return;
        const schedule = {
            appId,
            storageConnectionId: storage.id,
            schedule: DEFAULT_DATABASE_BACKUP.schedule,
            enabled: true,
            retentionMode: "COUNT" as const,
            retentionCount: DEFAULT_DATABASE_BACKUP.retentionCount,
        };
        if (schedules === 0)
            await this.save(organizationId, { ...schedule, name: `${app.name} backups`, kind: "DATABASE_LOGICAL" });
        if (continuous)
            await this.save(organizationId, {
                ...schedule,
                name: `${app.name} continuous backups`,
                kind: "POSTGRES_PHYSICAL",
            });
    }

    private async everContinuous(appId: string, schedules: number) {
        if (schedules === 0) return false;
        const continuous = await dataAccess.client.backupPolicy.count({ where: { appId, kind: "POSTGRES_PHYSICAL" } });
        return continuous > 0;
    }

    /**
     * A Volume has no copy on another Server, so a Backup is what brings it back after a Server loss. A database's
     * Volume gets none while an enabled database Backup schedule covers the database.
     */
    async backUpVolumeByDefault(organizationId: string, volumeId: string): Promise<void> {
        const volume = await dataAccess.client.appVolume.findFirst({
            where: {
                id: volumeId,
                sharedVolumeId: null,
                app: { project: { organizationId }, NOT: DATABASE_BACKED_UP },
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

    /** One a person made or saved stays. */
    private async removeCoveredVolumeDefaults(where: Prisma.AppWhereInput = {}): Promise<number> {
        const removed = await dataAccess.client.backupPolicy.updateMany({
            where: { kind: "VOLUME", byDefault: true, deletedAt: null, app: { ...where, ...DATABASE_BACKED_UP } },
            data: { deletedAt: new Date(), enabled: false },
        });
        return removed.count;
    }

    /** A deleted schedule counts as one, so a database or Volume whose schedule a person deleted stays without. */
    async backUpMissingDefaults(): Promise<void> {
        if (!fastployBackupsService.available()) return;
        if ((await this.removeCoveredVolumeDefaults()) > 0) await backupSchedulesSignal.publish({});
        const volumes = await dataAccess.client.appVolume.findMany({
            where: {
                sharedVolumeId: null,
                backupPolicies: { none: {} },
                app: { deletionStatus: null, NOT: DATABASE_BACKED_UP },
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
                appType: { in: [...DATABASE_BACKUP_APP_TYPES] },
                environment: { type: "PRODUCTION" },
                deletionStatus: null,
                OR: [
                    { backupPolicies: { none: { kind: { not: "VOLUME" } } } },
                    { appType: "POSTGRES", backupPolicies: { none: { kind: "POSTGRES_PHYSICAL" } } },
                ],
                stackMemberships: { none: { stack: { configurationMode: "FILE" } } },
            },
            select: { id: true, name: true, project: { select: { organizationId: true } } },
        });
        await mapConcurrent(apps, 4, (app) =>
            this.backUpByDefault(app.project.organizationId, app.id).catch((error) =>
                console.warn(`[Backups] No default backups for ${app.name} (${app.id}):`, error),
            ),
        );
    }

    async save(organizationId: string, input: BackupPolicyEditModel): Promise<BackupPolicy> {
        this.validateSchedule(input.schedule);
        if (input.verificationMode === "SCHEDULED" && input.verificationSchedule) {
            this.validateSchedule(input.verificationSchedule);
        }
        const encryptedRecoveryKey = input.id ? undefined : CryptoUtils.encrypt(randomBytes(32).toString("base64url"));
        return appDeploymentService.withMutableApp(input.appId, async () => {
            const saved = await dataAccess.client.$transaction((client) =>
                this.persist(client, organizationId, input, encryptedRecoveryKey),
            );
            if (saved.enabled && saved.kind === "POSTGRES_PHYSICAL") {
                try {
                    await postgresWalStreamService.reconcile(saved.id);
                } catch (error) {
                    await dataAccess.client.backupPolicy.update({ where: { id: saved.id }, data: { enabled: false } });
                    throw error;
                }
            }
            if (saved.enabled && saved.kind !== "VOLUME") await this.removeCoveredVolumeDefaults({ id: input.appId });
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
            const policy = await dataAccess.client.backupPolicy.findFirst({
                where: { id, organizationId, appId: target.appId },
            });
            if (policy) await this.syncProtection(policy, enabled);
            if (enabled && target.kind !== "VOLUME") await this.removeCoveredVolumeDefaults({ id: target.appId });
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

    /** So the database keeps no WAL for it. */
    private async syncProtection(policy: BackupPolicy, enabled: boolean): Promise<void> {
        if (policy.kind !== "POSTGRES_PHYSICAL") return;
        try {
            if (enabled) await postgresWalStreamService.reconcile(policy.id);
            else await postgresWalStreamService.remove(policy.id, { dropSlot: true });
        } catch (error) {
            await dataAccess.client.backupPolicy.update({ where: { id: policy.id }, data: { enabled: !enabled } });
            await postgresWalStreamService
                .reconcile(policy.id)
                .catch((restoreError: unknown) =>
                    console.error("[BackupPolicy] The WAL stream was not put back.", { id: policy.id, restoreError }),
                );
            throw error;
        }
    }

    async delete(organizationId: string, id: string): Promise<void> {
        const target = await this.findMutationTarget(organizationId, id);
        return appDeploymentService.withMutableApp(target.appId, async () => {
            // Only Continuous PostgreSQL runs something on the Compute; a database or Volume schedule is just a row.
            if (target.kind === "POSTGRES_PHYSICAL") await postgresWalStreamService.remove(id, { dropSlot: true });
            const result = await dataAccess.client.backupPolicy.updateMany({
                where: { id, organizationId, appId: target.appId, deletedAt: null },
                data: { deletedAt: new Date(), enabled: false },
            });
            if (result.count !== 1) throw new ServiceException("Backup schedule not found.");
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
                where: { id: input.storageConnectionId, organizationId },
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

/** 17 or newer, whose incremental Backups Continuous Backups take. */
function supportsContinuous(app: { appType: string; containerImageSource: string | null }) {
    try {
        const { version } = backupPolicyUtils.databaseSource(app.appType, app.containerImageSource);
        backupPolicyUtils.assertKindSupported("POSTGRES_PHYSICAL", "POSTGRESQL", version);
        return true;
    } catch {
        return false;
    }
}

const backupPolicyService = new BackupPolicyService();
export default backupPolicyService;

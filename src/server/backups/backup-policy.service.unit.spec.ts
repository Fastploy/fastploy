const mocks = vi.hoisted(() => ({
    dropSlots: vi.fn(),
    appFind: vi.fn(),
    ensureManaged: vi.fn(),
    defaultApp: vi.fn(),
    missingApps: vi.fn(),
    available: vi.fn(),
    assertKindSupported: vi.fn(),
    assertMayHoldStorageKey: vi.fn(),
    configurePostgres: vi.fn(),
    createPolicy: vi.fn(),
    deletePolicyResources: vi.fn(),
    disablePolicy: vi.fn(),
    updatePolicy: vi.fn(),
    updateManyPolicies: vi.fn(),
    databaseSource: vi.fn(),
    encrypt: vi.fn(),
    findExisting: vi.fn(),
    findPolicy: vi.fn(),
    findPolicies: vi.fn(),
    volumeFind: vi.fn(),
    volumeFindMany: vi.fn(),
    reconcile: vi.fn(),
    storageFind: vi.fn(),
    transaction: vi.fn(),
    withMutableApp: vi.fn(),
    removePolicies: vi.fn(),
}));

const transactionClient = {
    app: { findFirst: mocks.appFind },
    objectStorageConnection: { findFirst: mocks.storageFind },
    backupPolicy: { create: mocks.createPolicy, findFirst: mocks.findExisting, update: mocks.updatePolicy },
};

vi.mock("../adapters/db.client", () => ({
    default: {
        client: {
            $transaction: mocks.transaction,
            app: { findFirst: mocks.defaultApp, findMany: mocks.missingApps },
            appVolume: { findFirst: mocks.volumeFind, findMany: mocks.volumeFindMany },
            backupPolicy: {
                findFirst: mocks.findPolicy,
                findMany: mocks.findPolicies,
                update: mocks.disablePolicy,
                updateMany: mocks.updateManyPolicies,
            },
        },
    },
}));
vi.mock("../connections/fastploy-backups.service", () => ({
    default: { ensure: mocks.ensureManaged, available: mocks.available },
}));
vi.mock("./backup-policy.utils", async (importOriginal) => ({
    ...(await importOriginal<typeof import("./backup-policy.utils")>()),
    default: {
        assertKindSupported: mocks.assertKindSupported,
        assertMayHoldStorageKey: mocks.assertMayHoldStorageKey,
        databaseSource: mocks.databaseSource,
    },
}));
vi.mock("../utils/crypto.utils", async (importOriginal) => {
    const { CryptoUtils } = await importOriginal<typeof import("../utils/crypto.utils")>();
    return { CryptoUtils: { ...CryptoUtils, encrypt: mocks.encrypt } };
});
vi.mock("../utils/env-var.utils", () => ({
    EnvVarUtils: { decrypt: (stored: string | null) => (stored ? JSON.parse(stored) : {}) },
}));
vi.mock("../deployments/app-deployment.service", () => ({ default: { withMutableApp: mocks.withMutableApp } }));
vi.mock("./postgres-wal-stream.service", () => ({
    default: {
        reconcile: mocks.configurePostgres,
        remove: mocks.deletePolicyResources,
        dropLeftSlotsOf: mocks.dropSlots,
    },
}));
vi.mock("./backup-policy-removal.service", () => ({ default: { remove: mocks.removePolicies } }));
vi.mock("../signals/backup-schedules.signal", () => ({ backupSchedulesSignal: { publish: mocks.reconcile } }));

import { type BackupPolicyEditModel, DATABASE_BACKUP_APP_TYPES } from "@/shared/model/backup-policy-edit.model";
import { ServiceException } from "@/shared/model/service.exception.model";
import backupPolicyService from "./backup-policy.service";

const logicalPolicyInput: BackupPolicyEditModel = {
    appId: "app-1",
    storageConnectionId: "11111111-1111-4111-8111-111111111111",
    name: "Database",
    kind: "DATABASE_LOGICAL",
    schedule: "0 2 * * *",
    enabled: true,
    retentionMode: "COUNT",
    retentionCount: 14,
};

describe("BackupPolicyService", () => {
    beforeEach(() => {
        vi.clearAllMocks();
        mocks.withMutableApp.mockImplementation((_appId, operation) => operation());
        mocks.transaction.mockImplementation((callback) => callback(transactionClient));
        mocks.appFind.mockResolvedValue({
            id: "app-1",
            appType: "POSTGRES",
            containerImageSource: "postgres:18",
            encryptedVariables: JSON.stringify({ POSTGRES_PASSWORD: "known-password" }),
            appPorts: [{ port: 5432, protocol: "TCP" }],
            environmentId: "environment-1",
            environment: { computeId: "compute-1" },
            appVolumes: [{ id: "volume-1" }],
        });
        mocks.storageFind.mockResolvedValue({ id: "11111111-1111-4111-8111-111111111111" });
        mocks.databaseSource.mockReturnValue({ engine: "POSTGRESQL", version: "18" });
        mocks.encrypt.mockReturnValue("encrypted-recovery-key");
        mocks.createPolicy.mockImplementation(({ data }) => Promise.resolve({ id: "policy-1", ...data }));
        mocks.findPolicy.mockResolvedValue({
            id: "policy-1",
            appId: "app-1",
            kind: "POSTGRES_PHYSICAL",
            databaseEngine: "POSTGRESQL",
            databaseVersion: "18",
            app: {
                id: "app-1",
                appType: "POSTGRES",
                containerImageSource: "postgres:18",
                encryptedVariables: JSON.stringify({ POSTGRES_PASSWORD: "known-password" }),
                appPorts: [{ port: 5432, protocol: "TCP" }],
            },
            deletedAt: null,
        });
        mocks.updateManyPolicies.mockResolvedValue({ count: 1 });
        mocks.removePolicies.mockResolvedValue(1);
        mocks.volumeFindMany.mockResolvedValue([]);
        mocks.reconcile.mockResolvedValue(undefined);
        mocks.updatePolicy.mockImplementation(({ data }) => Promise.resolve({ id: "policy-1", ...data }));
    });

    it("persists continuous PostgreSQL protection with GFS retention", async () => {
        const input: BackupPolicyEditModel = {
            appId: "app-1",
            storageConnectionId: "11111111-1111-4111-8111-111111111111",
            name: "Production PostgreSQL",
            kind: "POSTGRES_PHYSICAL",
            schedule: "0 2 * * *",
            enabled: false,
            verificationMode: "SCHEDULED",
            verificationSchedule: "0 4 * * 0",
            retentionMode: "GFS",
            keepHourly: 24,
            keepDaily: 14,
            keepWeekly: 8,
            keepMonthly: 12,
            keepYearly: 3,
        };

        const saved = await backupPolicyService.save("organization-1", input);

        expect(saved).toMatchObject({
            kind: "POSTGRES_PHYSICAL",
            retentionMode: "GFS",
            keepDaily: 14,
            verificationMode: "SCHEDULED",
            verificationSchedule: "0 4 * * 0",
        });
        expect(mocks.assertKindSupported).toHaveBeenCalledWith("POSTGRES_PHYSICAL", "POSTGRESQL", "18");
        expect(mocks.withMutableApp).toHaveBeenCalledWith("app-1", expect.any(Function));
        expect(mocks.reconcile).toHaveBeenCalledWith({});
    });

    it("refuses a Storage Connection whose key the database's Environment may not hold, saving nothing", async () => {
        const storage = { id: "11111111-1111-4111-8111-111111111111", name: "Offsite", managed: false };
        mocks.storageFind.mockResolvedValue(storage);
        mocks.assertMayHoldStorageKey.mockImplementationOnce(() => {
            throw new ServiceException("The key of Offsite reaches its whole bucket.");
        });

        await expect(backupPolicyService.save("organization-1", logicalPolicyInput)).rejects.toThrow(
            "The key of Offsite reaches its whole bucket.",
        );

        expect(mocks.assertMayHoldStorageKey).toHaveBeenCalledWith(
            storage,
            expect.objectContaining({ id: "app-1", environment: { computeId: "compute-1" } }),
        );
        expect(mocks.createPolicy).not.toHaveBeenCalled();
        expect(mocks.reconcile).not.toHaveBeenCalled();
    });

    it("rejects moving an existing schedule to another Storage Connection", async () => {
        mocks.findExisting.mockResolvedValue({
            id: "policy-1",
            appId: "app-1",
            kind: "DATABASE_LOGICAL",
            storageConnectionId: "old-storage",
        });
        await expect(
            backupPolicyService.save("organization-1", {
                id: "policy-1",
                appId: "app-1",
                storageConnectionId: "11111111-1111-4111-8111-111111111111",
                name: "Database",
                kind: "DATABASE_LOGICAL",
                schedule: "0 2 * * *",
                enabled: false,
                retentionMode: "COUNT",
                retentionCount: 14,
            }),
        ).rejects.toThrow(
            "A Backup schedule's Storage Connection cannot change. Create a new schedule for the new destination.",
        );
        expect(mocks.updatePolicy).not.toHaveBeenCalled();
    });

    it("backs a new Production database up daily to Fastploy Backups, once", async () => {
        const save = vi.spyOn(backupPolicyService, "save").mockResolvedValue({} as never);
        onTestFinished(() => save.mockRestore());
        mocks.ensureManaged.mockResolvedValue({ id: "fastploy" });
        mocks.defaultApp.mockResolvedValueOnce({ name: "db" });
        await backupPolicyService.backUpByDefault("organization-1", "app-1");
        expect(mocks.defaultApp).toHaveBeenCalledWith({
            where: {
                id: "app-1",
                project: { organizationId: "organization-1" },
                environment: { type: "PRODUCTION" },
                stackMemberships: { none: { stack: { configurationMode: "FILE" } } },
                appType: { in: DATABASE_BACKUP_APP_TYPES },
                NOT: {
                    appType: { in: DATABASE_BACKUP_APP_TYPES },
                    backupPolicies: { some: { kind: { not: "VOLUME" } } },
                },
            },
            select: { name: true },
        });
        expect(save.mock.calls).toEqual([
            [
                "organization-1",
                {
                    appId: "app-1",
                    storageConnectionId: "fastploy",
                    name: "db backups",
                    kind: "DATABASE_LOGICAL",
                    schedule: "0 3 * * *",
                    enabled: true,
                    retentionMode: "COUNT",
                    retentionCount: 7,
                },
            ],
        ]);
        save.mockClear();
        // Not a Production database, or one that has or had a database schedule.
        mocks.defaultApp.mockResolvedValueOnce(null);
        await backupPolicyService.backUpByDefault("organization-1", "app-1");
        mocks.defaultApp.mockResolvedValueOnce({ name: "db" });
        mocks.ensureManaged.mockResolvedValueOnce(undefined);
        await backupPolicyService.backUpByDefault("organization-1", "app-1");
        expect(save).not.toHaveBeenCalled();
    });

    it("backs up Production databases that never had a schedule, outside a fastploy.yaml, one by one", async () => {
        const byDefault = vi.spyOn(backupPolicyService, "backUpByDefault");
        onTestFinished(() => byDefault.mockRestore());
        byDefault.mockRejectedValueOnce(new Error("latest is not a version")).mockResolvedValue(undefined);
        const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
        onTestFinished(() => warn.mockRestore());
        mocks.available.mockReturnValueOnce(false);
        await backupPolicyService.backUpMissingDefaults();
        expect(mocks.missingApps).not.toHaveBeenCalled();

        mocks.available.mockReturnValue(true);
        mocks.missingApps.mockResolvedValue([
            { id: "old-db", name: "old", project: { organizationId: "org-1" } },
            { id: "other-db", name: "other", project: { organizationId: "org-2" } },
        ]);
        await backupPolicyService.backUpMissingDefaults();
        expect(mocks.missingApps).toHaveBeenCalledWith(
            expect.objectContaining({
                where: {
                    OR: [
                        expect.objectContaining({
                            environment: { type: "PRODUCTION" },
                            backupPolicies: { none: { kind: { not: "VOLUME" } } },
                            stackMemberships: { none: { stack: { configurationMode: "FILE" } } },
                        }),
                        expect.objectContaining({ appType: "POSTGRES" }),
                    ],
                },
            }),
        );
        expect(byDefault).toHaveBeenCalledWith("org-1", "old-db");
        const volumeDefault = vi.spyOn(backupPolicyService, "backUpVolumeByDefault").mockResolvedValue(undefined);
        onTestFinished(() => volumeDefault.mockRestore());
        mocks.volumeFindMany.mockResolvedValueOnce([
            { id: "volume-1", app: { name: "web", project: { organizationId: "org-3" } } },
        ]);
        await backupPolicyService.backUpMissingDefaults();
        expect(mocks.volumeFindMany).toHaveBeenLastCalledWith(
            expect.objectContaining({
                where: expect.objectContaining({
                    sharedVolumeId: null,
                    backupPolicies: { none: {} },
                    app: {
                        deletionStatus: null,
                        NOT: [
                            {
                                appType: { in: DATABASE_BACKUP_APP_TYPES },
                                backupPolicies: { some: { kind: { not: "VOLUME" } } },
                            },
                            { OR: [{ previewSourceAppId: { not: null } }, { environment: { type: "PREVIEW" } }] },
                        ],
                    },
                }),
            }),
        );
        expect(volumeDefault).toHaveBeenCalledWith("org-3", "volume-1");
        expect(byDefault).toHaveBeenCalledWith("org-2", "other-db");
        expect(warn).toHaveBeenCalledWith(expect.stringContaining("old (old-db)"), expect.any(Error));
    });

    it("backs every new Volume up daily to Fastploy Backups, kept 7 days, once, and never an attached one", async () => {
        const save = vi.spyOn(backupPolicyService, "save").mockResolvedValue({ id: "policy-1" } as never);
        onTestFinished(() => save.mockRestore());
        mocks.ensureManaged.mockResolvedValue({ id: "fastploy" });
        mocks.volumeFind.mockResolvedValueOnce({
            appId: "app-1",
            containerMountPath: "/data",
            app: { name: "web" },
            _count: { backupPolicies: 0 },
        });
        await backupPolicyService.backUpVolumeByDefault("organization-1", "volume-1");
        expect(mocks.volumeFind).toHaveBeenCalledWith(
            expect.objectContaining({ where: expect.objectContaining({ id: "volume-1", sharedVolumeId: null }) }),
        );
        expect(save).toHaveBeenCalledWith("organization-1", {
            appId: "app-1",
            volumeId: "volume-1",
            storageConnectionId: "fastploy",
            name: "web /data backups",
            kind: "VOLUME",
            schedule: "30 3 * * *",
            enabled: true,
            retentionMode: "TIME",
            retentionDays: 7,
        });
        expect(mocks.disablePolicy).toHaveBeenCalledWith({ where: { id: "policy-1" }, data: { byDefault: true } });
        save.mockClear();
        mocks.volumeFind.mockResolvedValueOnce(null);
        await backupPolicyService.backUpVolumeByDefault("organization-1", "attached");
        mocks.volumeFind.mockResolvedValueOnce({
            appId: "app-1",
            containerMountPath: "/data",
            app: { name: "web" },
            _count: { backupPolicies: 1 },
        });
        await backupPolicyService.backUpVolumeByDefault("organization-1", "volume-1");
        expect(save).not.toHaveBeenCalled();
    });

    it("lets a Volume schedule back up to Fastploy Backups, any retention", async () => {
        mocks.storageFind.mockResolvedValueOnce({ id: "fastploy", managed: true });
        mocks.appFind.mockResolvedValueOnce({
            id: "app-1",
            environmentId: "env-1",
            environment: { computeId: "compute-1" },
            appVolumes: [{ id: "volume-1" }],
        });
        mocks.createPolicy.mockResolvedValueOnce({ id: "policy-1", kind: "VOLUME", enabled: false });
        await backupPolicyService.save("organization-1", {
            appId: "app-1",
            volumeId: "volume-1",
            storageConnectionId: "11111111-1111-4111-8111-111111111111",
            name: "Volume",
            kind: "VOLUME",
            schedule: "0 2 * * *",
            enabled: false,
            retentionMode: "TIME",
            retentionDays: 7,
        });
        expect(mocks.createPolicy).toHaveBeenCalledWith({
            data: expect.objectContaining({
                kind: "VOLUME",
                volumeId: "volume-1",
                retentionMode: "TIME",
                retentionDays: 7,
                verificationMode: "SCHEDULED",
                verificationSchedule: "30 4 * * 0",
            }),
        });
        expect(mocks.configurePostgres).not.toHaveBeenCalled();
    });

    it.each([
        [{ verificationMode: "MANUAL" }, { verificationMode: "MANUAL", verificationSchedule: null }],
        [{ verificationMode: "AFTER_BACKUP" }, { verificationMode: "AFTER_BACKUP", verificationSchedule: null }],
        [
            { verificationMode: "SCHEDULED", verificationSchedule: "0 6 * * 1" },
            { verificationMode: "SCHEDULED", verificationSchedule: "0 6 * * 1" },
        ],
    ] as const)("tests a Volume schedule's Backups as it chose: %j", async (chosen, stored) => {
        mocks.storageFind.mockResolvedValueOnce({ id: "own", managed: false });
        mocks.appFind.mockResolvedValueOnce({
            id: "app-1",
            environmentId: "env-1",
            environment: { computeId: "compute-1" },
            appVolumes: [{ id: "volume-1" }],
        });
        mocks.createPolicy.mockResolvedValueOnce({ id: "policy-1", kind: "VOLUME", enabled: false });
        await backupPolicyService.save("organization-1", {
            appId: "app-1",
            volumeId: "volume-1",
            storageConnectionId: "11111111-1111-4111-8111-111111111111",
            name: "Volume",
            kind: "VOLUME",
            schedule: "0 2 * * *",
            enabled: false,
            retentionMode: "TIME",
            retentionDays: 7,
            ...chosen,
        });
        expect(mocks.createPolicy).toHaveBeenCalledWith({ data: expect.objectContaining(stored) });
    });

    it("streams Continuous PostgreSQL to Fastploy Backups, which counts its WAL, as soon as it is saved on", async () => {
        mocks.storageFind.mockResolvedValueOnce({ id: "fastploy", managed: true });
        await backupPolicyService.save("organization-1", {
            appId: "app-1",
            storageConnectionId: "11111111-1111-4111-8111-111111111111",
            name: "Continuous",
            kind: "POSTGRES_PHYSICAL",
            schedule: "0 2 * * *",
            enabled: true,
            retentionMode: "COUNT",
            retentionCount: 7,
        });
        expect(mocks.configurePostgres).toHaveBeenCalledWith("policy-1");
    });

    it("fences policy enablement and its PostgreSQL protection side effect on the target App", async () => {
        await backupPolicyService.setEnabled("organization-1", "policy-1", true);

        expect(mocks.withMutableApp).toHaveBeenCalledWith("app-1", expect.any(Function));
        expect(mocks.updateManyPolicies).toHaveBeenCalledWith({
            where: { id: "policy-1", organizationId: "organization-1", appId: "app-1", deletedAt: null },
            data: { enabled: true, byDefault: false },
        });
        expect(mocks.configurePostgres).toHaveBeenCalledWith("policy-1");
    });

    it("stays off when its WAL stream cannot start", async () => {
        mocks.configurePostgres.mockRejectedValueOnce(new Error("Compute is offline."));

        await expect(backupPolicyService.setEnabled("organization-1", "policy-1", true)).rejects.toThrow(
            "Compute is offline.",
        );

        expect(mocks.disablePolicy).toHaveBeenCalledWith({ where: { id: "policy-1" }, data: { enabled: false } });
    });

    it("turns a schedule off before its stream and slots go, on the target App, also when its database can't answer", async () => {
        const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
        onTestFinished(() => warn.mockRestore());
        mocks.dropSlots.mockRejectedValueOnce(new Error("Start the database."));

        await backupPolicyService.setEnabled("organization-1", "policy-1", false);

        expect(mocks.withMutableApp).toHaveBeenCalledWith("app-1", expect.any(Function));
        expect(mocks.updateManyPolicies).toHaveBeenCalledWith({
            where: { id: "policy-1", organizationId: "organization-1", appId: "app-1", deletedAt: null },
            data: { enabled: false, byDefault: false },
        });
        expect(mocks.deletePolicyResources).toHaveBeenCalledWith("policy-1");
        expect(mocks.dropSlots).toHaveBeenCalledWith("app-1");
        expect(mocks.updateManyPolicies).toHaveBeenCalledBefore(mocks.deletePolicyResources);
        expect(mocks.reconcile).toHaveBeenCalled();
    });

    it("deletes a schedule with its Backups before its stream and slots go, also when its database can't answer", async () => {
        const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
        onTestFinished(() => warn.mockRestore());
        mocks.dropSlots.mockRejectedValueOnce(new Error("Start the database."));

        await backupPolicyService.delete("organization-1", "policy-1");

        expect(mocks.withMutableApp).toHaveBeenCalledWith("app-1", expect.any(Function));
        expect(mocks.removePolicies).toHaveBeenCalledExactlyOnceWith({
            id: "policy-1",
            organizationId: "organization-1",
            appId: "app-1",
        });
        expect(mocks.removePolicies).toHaveBeenCalledBefore(mocks.deletePolicyResources);
        expect(mocks.dropSlots).toHaveBeenCalledWith("app-1");
        expect(mocks.reconcile).toHaveBeenCalled();
    });

    it("deletes a database schedule without Compute cleanup, and says when it is already gone", async () => {
        mocks.findPolicy.mockResolvedValue({ appId: "app-1", kind: "DATABASE_LOGICAL" });

        await backupPolicyService.delete("organization-1", "policy-1");

        expect(mocks.deletePolicyResources).not.toHaveBeenCalled();
        expect(mocks.removePolicies).toHaveBeenCalledOnce();
        mocks.removePolicies.mockResolvedValueOnce(0);
        await expect(backupPolicyService.delete("organization-1", "policy-1")).rejects.toThrow(
            "Backup schedule not found.",
        );
    });

    it("deletes the default Volume schedule a database schedule turned on covers, and keeps it when a restore needs it", async () => {
        const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
        onTestFinished(() => warn.mockRestore());
        mocks.createPolicy.mockResolvedValue({ id: "policy-1", kind: "DATABASE_LOGICAL", enabled: true });

        await backupPolicyService.save("organization-1", logicalPolicyInput);

        expect(mocks.removePolicies).toHaveBeenCalledWith({
            kind: "VOLUME",
            byDefault: true,
            app: {
                id: "app-1",
                appType: { in: DATABASE_BACKUP_APP_TYPES },
                backupPolicies: { some: { kind: { not: "VOLUME" }, enabled: true, deletedAt: null } },
            },
        });
        mocks.removePolicies.mockRejectedValueOnce(new ServiceException("A restore still needs these Backups."));
        await expect(backupPolicyService.save("organization-1", logicalPolicyInput)).resolves.toMatchObject({
            id: "policy-1",
        });
        expect(warn).toHaveBeenCalled();
    });

    it("does not mutate policy or protection when an active Restore rejects admission", async () => {
        mocks.withMutableApp.mockRejectedValueOnce(new Error("active Restore"));

        await expect(
            backupPolicyService.save("organization-1", {
                appId: "app-1",
                storageConnectionId: "11111111-1111-4111-8111-111111111111",
                name: "Physical",
                kind: "POSTGRES_PHYSICAL",
                schedule: "0 2 * * *",
                enabled: true,
                retentionMode: "GFS",
                keepHourly: 24,
                keepDaily: 14,
                keepWeekly: 8,
                keepMonthly: 12,
                keepYearly: 3,
            }),
        ).rejects.toThrow("active Restore");
        expect(mocks.transaction).not.toHaveBeenCalled();
        expect(mocks.configurePostgres).not.toHaveBeenCalled();
        expect(mocks.reconcile).not.toHaveBeenCalled();
    });

    it("rejects a recognized database without usable connection settings before policy persistence", async () => {
        mocks.appFind.mockResolvedValue({
            id: "app-1",
            appType: "POSTGRES",
            containerImageSource: "postgres:18",
            encryptedVariables: JSON.stringify({ POSTGRES_PASSWORD_FILE: "/run/secrets/database" }),
            appPorts: [{ port: 5432, protocol: "TCP" }],
            appVolumes: [],
        });
        mocks.createPolicy.mockClear();
        await expect(backupPolicyService.save("organization-1", logicalPolicyInput)).rejects.toThrow(
            "POSTGRES_PASSWORD_FILE",
        );
        expect(mocks.createPolicy).not.toHaveBeenCalled();
    });

    it("does not enable a policy after its database credentials become unknown", async () => {
        mocks.findPolicy.mockResolvedValue({
            id: "policy-1",
            appId: "app-1",
            kind: "DATABASE_LOGICAL",
            databaseEngine: "POSTGRESQL",
            databaseVersion: "18",
            app: {
                id: "app-1",
                appType: "POSTGRES",
                containerImageSource: "postgres:18",
                encryptedVariables: null,
                appPorts: [{ port: 5432, protocol: "TCP" }],
            },
        });
        mocks.updateManyPolicies.mockClear();
        await expect(backupPolicyService.setEnabled("organization-1", "policy-1", true)).rejects.toThrow(
            "POSTGRES_PASSWORD",
        );
        expect(mocks.updateManyPolicies).not.toHaveBeenCalled();
    });
    it("reads each App's enabled schedules with when its last Backup finished, and asks nothing for no Apps", async () => {
        const finished = new Date("2026-12-07T03:00:00Z");
        mocks.findPolicies.mockResolvedValue([
            {
                appId: "db",
                volumeId: null,
                kind: "DATABASE_LOGICAL",
                schedule: "0 3 * * *",
                runs: [{ finishedAt: finished }],
            },
            { appId: "cache", volumeId: "v1", kind: "VOLUME", schedule: "0 4 * * *", runs: [] },
        ]);
        await expect(backupPolicyService.getLastBackups("org-1", ["db", "cache"])).resolves.toEqual([
            { appId: "db", volumeId: null, kind: "DATABASE_LOGICAL", schedule: "0 3 * * *", lastBackupAt: finished },
            { appId: "cache", volumeId: "v1", kind: "VOLUME", schedule: "0 4 * * *", lastBackupAt: null },
        ]);
        expect(mocks.findPolicies).toHaveBeenCalledWith(
            expect.objectContaining({
                where: { organizationId: "org-1", appId: { in: ["db", "cache"] }, enabled: true, deletedAt: null },
            }),
        );
        expect(mocks.findPolicies.mock.calls[0][0].select.runs).toMatchObject({
            where: { status: "COMPLETED", finishedAt: { not: null } },
            take: 1,
        });

        mocks.findPolicies.mockClear();
        await expect(backupPolicyService.getLastBackups("org-1", [])).resolves.toEqual([]);
        expect(mocks.findPolicies).not.toHaveBeenCalled();
    });
});

const mocks = vi.hoisted(() => ({
    resolve: vi.fn(),
    authorize: vi.fn(),
    appAccess: vi.fn(),
    rows: vi.fn(),
    apps: vi.fn(),
    storage: vi.fn(),
    findPolicy: vi.fn(),
    findVolume: vi.fn(),
    audit: vi.fn(),
    startRestore: vi.fn(),
    startVolumeRestore: vi.fn(),
    undoVolumeRestore: vi.fn(),
    cancelVolumeRestore: vi.fn(),
    rollbackDatabase: vi.fn(),
    cancelRestore: vi.fn(),
    cancelVerification: vi.fn(),
    exportPackage: vi.fn(),
    assertEditable: vi.fn(),
    savePolicy: vi.fn(),
    deletePolicy: vi.fn(),
    startManual: vi.fn(),
    startVolumeBackup: vi.fn(),
    environments: vi.fn(),
    environmentAccess: vi.fn(),
    startNewDatabase: vi.fn(),
}));
vi.mock("@/api/resolvers", () => ({ resolve: mocks.resolve }));
vi.mock("@/api/authorize", () => ({ authorize: mocks.authorize, requireOperator: vi.fn() }));
vi.mock("@/api/v1/app/app-access", () => ({ requireApiAppAccess: mocks.appAccess }));
vi.mock("@/server/adapters/db.client", () => ({
    default: {
        client: {
            backupPolicy: { findFirst: mocks.findPolicy },
            appVolume: { findFirst: mocks.findVolume },
            environment: { findMany: mocks.environments },
            activityEvent: { create: vi.fn() },
        },
    },
}));
vi.mock("@/server/apps/app.service", () => ({ default: { getAllForOrganization: mocks.apps } }));
vi.mock("@/server/apps/app-source-ownership.service", () => ({
    default: { assertBackupsEditable: mocks.assertEditable },
}));
vi.mock("@/server/backups/backup-catalog.service", () => ({ default: { getRows: mocks.rows } }));
vi.mock("@/server/backups/backup-execution.service", () => ({ default: { startManual: mocks.startManual } }));
vi.mock("@/server/backups/backup-operation-cancellation.service", () => ({
    default: {
        cancelVerification: mocks.cancelVerification,
        cancelBackup: vi.fn(),
        cancelRestore: mocks.cancelRestore,
    },
}));
vi.mock("@/server/backups/backup-policy.service", () => ({
    default: { save: mocks.savePolicy, delete: mocks.deletePolicy },
}));
vi.mock("@/server/backups/backup-recovery-package.service", () => ({ default: { export: mocks.exportPackage } }));
vi.mock("@/server/backups/backup-verification.service", () => ({ default: { start: vi.fn() } }));
vi.mock("@/server/backups/database-restore.service", () => ({
    default: { start: mocks.startRestore, rollback: mocks.rollbackDatabase },
}));
vi.mock("@/server/backups/volume-backup.service", () => ({
    default: { startManual: mocks.startVolumeBackup },
}));
vi.mock("@/server/backups/restore-audit.utils", () => ({
    auditRestoreRequest: (_session: unknown, target: unknown, details: unknown, run: () => Promise<unknown>) => {
        mocks.audit(target, details);
        return run();
    },
}));
vi.mock("@/server/backups/volume-restore.service", () => ({
    default: { start: mocks.startVolumeRestore, undo: mocks.undoVolumeRestore, cancel: mocks.cancelVolumeRestore },
}));
vi.mock("@/server/backups/new-database-restore.service", () => ({ default: { start: mocks.startNewDatabase } }));
vi.mock("@/server/deployments/deployment-origin.utils", () => ({ originOf: async () => ({ kind: "deploy" }) }));
vi.mock("@/server/utils/shared-authorization.utils", () => ({
    ensureCreateAppInEnvironment: mocks.environmentAccess,
}));
vi.mock("@/server/connections/object-storage-connection.service", () => ({ default: { getAll: mocks.storage } }));

import { createTestApp } from "@/__tests__/app-test.utils";
import { ApiNotFoundException, ServiceException } from "@/shared/model/service.exception.model";
import { appRoutesUnderTest, TEST_SESSION } from "./app-routes-test.utils";
import { backupsRoutes } from "./backups.routes";

const call = appRoutesUnderTest(backupsRoutes);

beforeEach(() => {
    vi.clearAllMocks();
    mocks.resolve.mockResolvedValue({ rows: { row: { targetAppId: "database" } }, subject: {} });
    mocks.appAccess.mockResolvedValue({ id: "database" });
    mocks.environments.mockResolvedValue([]);
});

describe("the Backups page on /api/app", () => {
    it("lists the schedules, the Apps the person may back up, and storage without its keys", async () => {
        const database = createTestApp({ id: "database", appType: "POSTGRES" });
        const web = createTestApp({ id: "web", appType: "APP", appVolumes: [] });
        mocks.rows.mockResolvedValue([]);
        mocks.apps.mockResolvedValue([database, web]);
        mocks.storage.mockResolvedValue([
            { id: "bucket", name: "Bucket", managed: false, encryptedAccessKeyId: "x", encryptedSecretKey: "y" },
        ]);
        mocks.environments.mockResolvedValue([
            { id: "production", name: "Production", projectId: "shop", project: { name: "Shop" } },
        ]);
        const listed = await call("GET", "/backups");
        expect(listed.status).toBe(200);
        const body = listed.body as { apps: { id: string }[]; storageConnections: unknown[]; environments: unknown[] };
        expect(body.apps.map(({ id }) => id)).toEqual(["database"]);
        expect(body.storageConnections).toEqual([{ id: "bucket", name: "Bucket", managed: false }]);
        expect(body.environments).toEqual([
            { id: "production", name: "Production", projectId: "shop", projectName: "Shop" },
        ]);
        expect(mocks.rows).toHaveBeenCalledWith("org-1");
    });
});

describe("restores", () => {
    it("restores into a database the person may change, and records the request", async () => {
        const restored = await call("POST", "/backups/artifact-1/restore", { targetAppId: "database" });
        expect(restored.status).toBe(200);
        expect(mocks.appAccess).toHaveBeenCalledWith(expect.anything(), "database", "write");
        expect(mocks.audit).toHaveBeenCalledWith(
            { action: "backup.restore.start", targetType: "APP", targetId: "database" },
            { artifactId: "artifact-1", mode: "RECOVERY_POINT" },
        );
        expect(mocks.startRestore).toHaveBeenCalledWith("org-1", "artifact-1", "database", {
            mode: "RECOVERY_POINT",
            targetTime: undefined,
        });
    });

    it("restores into a new database in an Environment the person may add Apps to", async () => {
        const environment = { id: "staging", projectId: "shop", computeId: "compute", type: "STAGING" };
        mocks.environmentAccess.mockResolvedValue(environment);
        mocks.startNewDatabase.mockResolvedValue({ id: "restore-1", appId: "copy", name: "db-restored" });
        const restored = await call("POST", "/backups/artifact-1/restore-new", { environmentId: "staging" });
        expect(restored.status).toBe(200);
        expect(restored.body).toEqual({ appId: "copy", name: "db-restored", restoreRunId: "restore-1" });
        expect(mocks.environmentAccess).toHaveBeenCalledWith(expect.anything(), "staging");
        expect(mocks.startNewDatabase).toHaveBeenCalledWith("org-1", "artifact-1", {
            environment,
            name: undefined,
            origin: { kind: "deploy" },
        });
        expect(mocks.audit).toHaveBeenCalledWith(
            { action: "backup.restore_new.start", targetType: "ENVIRONMENT", targetId: "staging" },
            { artifactId: "artifact-1" },
        );
    });

    it("restores nothing into a database the person may not change", async () => {
        mocks.appAccess.mockRejectedValue(new ApiNotFoundException());
        const refused = await call("POST", "/backups/artifact-1/restore", { targetAppId: "other" });
        expect(refused.status).toBe(404);
        expect(mocks.startRestore).not.toHaveBeenCalled();
    });

    it("refuses a restore without the database to replace", async () => {
        expect((await call("POST", "/backups/artifact-1/restore", {})).status).toBe(422);
    });

    it("restores a Volume of the Organization only", async () => {
        mocks.findVolume.mockResolvedValueOnce(null);
        expect((await call("POST", "/backups/volume/artifact-1/restore", { volumeId: "elsewhere" })).status).toBe(404);
        mocks.findVolume.mockResolvedValueOnce({ appId: "web" });
        expect((await call("POST", "/backups/volume/artifact-1/restore", { volumeId: "volume-1" })).status).toBe(200);
        expect(mocks.appAccess).toHaveBeenCalledWith(expect.anything(), "web", "write");
        expect(mocks.startVolumeRestore).toHaveBeenCalledWith("org-1", "artifact-1", "volume-1");
    });
});

describe("undoing and cancelling restores", () => {
    it("undoes and cancels a Volume restore on its own service, a database restore on the database's", async () => {
        mocks.resolve.mockResolvedValue({ rows: { row: { targetAppId: "web", volumePhase: "SWAPPED" } }, subject: {} });
        expect((await call("POST", "/restores/restore-1/rollback", {})).status).toBe(200);
        expect((await call("POST", "/restores/restore-1/cancel", {})).status).toBe(200);
        expect(mocks.undoVolumeRestore).toHaveBeenCalledWith("org-1", "restore-1");
        expect(mocks.cancelVolumeRestore).toHaveBeenCalledWith("org-1", "restore-1");

        mocks.resolve.mockResolvedValue({ rows: { row: { targetAppId: "database", volumePhase: null } }, subject: {} });
        expect((await call("POST", "/restores/restore-2/rollback", {})).status).toBe(200);
        expect((await call("POST", "/restores/restore-2/cancel", {})).status).toBe(200);
        expect(mocks.rollbackDatabase).toHaveBeenCalledWith("org-1", "restore-2");
        expect(mocks.cancelRestore).toHaveBeenCalledWith("org-1", "restore-2");
        expect(mocks.undoVolumeRestore).toHaveBeenCalledOnce();
    });
});

describe("test restores and the recovery package", () => {
    it("stops a test restore", async () => {
        expect((await call("POST", "/verifications/verification-1/cancel", {})).status).toBe(200);
        expect(mocks.cancelVerification).toHaveBeenCalledWith("org-1", "verification-1");
    });

    it("answers the recovery package", async () => {
        mocks.exportPackage.mockResolvedValue('{"key":"k"}');
        const exported = await call("POST", "/backup-policies/policy-1/recovery-package", {});
        expect(exported).toEqual({ status: 200, body: { recoveryPackage: '{"key":"k"}' } });
    });
});

describe("an App's backup schedules", () => {
    it("saves a schedule on the App the path names", async () => {
        mocks.savePolicy.mockResolvedValue({ id: "policy-1" });
        const body = {
            appId: "ignored",
            storageConnectionId: crypto.randomUUID(),
            name: "Nightly",
            kind: "DATABASE_LOGICAL",
            schedule: "0 2 * * *",
            retentionCount: 7,
        };
        const saved = await call("POST", "/apps/database/backup-policies", body);
        expect(saved).toEqual({ status: 200, body: { policyId: "policy-1" } });
        expect(mocks.savePolicy).toHaveBeenCalledWith("org-1", expect.objectContaining({ appId: "database" }));
    });

    it("answers a schedule's field errors", async () => {
        const invalid = await call("POST", "/apps/database/backup-policies", { appId: "database", kind: "VOLUME" });
        expect(invalid.status).toBe(422);
        expect(mocks.savePolicy).not.toHaveBeenCalled();
    });

    it("finds no schedule of another App through this one", async () => {
        mocks.findPolicy.mockResolvedValue(null);
        expect((await call("DELETE", "/apps/database/backup-policies/policy-of-web")).status).toBe(404);
        expect((await call("POST", "/apps/database/backup-policies/policy-of-web/run", {})).status).toBe(404);
        expect(mocks.findPolicy).toHaveBeenCalledWith(
            expect.objectContaining({
                where: { id: "policy-of-web", appId: "database", organizationId: TEST_SESSION.organizationId },
            }),
        );
        expect(mocks.deletePolicy).not.toHaveBeenCalled();
    });

    it("deletes a schedule fastploy.yaml lets it change", async () => {
        mocks.findPolicy.mockResolvedValue({ id: "policy-1", appId: "database", kind: "DATABASE_LOGICAL" });
        expect((await call("DELETE", "/apps/database/backup-policies/policy-1")).status).toBe(200);
        expect(mocks.assertEditable).toHaveBeenCalledWith(expect.anything(), "database", "DATABASE_LOGICAL");
        expect(mocks.deletePolicy).toHaveBeenCalledWith("org-1", "policy-1");
    });

    it("runs a database or Volume schedule now, and says when a schedule can't run", async () => {
        const run = (kind: string, deletedAt: Date | null = null) => {
            mocks.findPolicy.mockResolvedValueOnce({ id: "policy-1", appId: "database", kind, deletedAt });
            return call("POST", "/apps/database/backup-policies/policy-1/run", {});
        };
        expect((await run("DATABASE_LOGICAL")).status).toBe(200);
        expect(mocks.startManual).toHaveBeenCalledWith("org-1", "policy-1");
        expect((await run("VOLUME")).status).toBe(200);
        expect(mocks.startVolumeBackup).toHaveBeenCalledWith("org-1", "policy-1");
        expect(await run("WAL")).toMatchObject({
            status: 400,
            body: { detail: "This backup schedule can't run manually. Wait for its next run." },
        });
        expect(await run("DATABASE_LOGICAL", new Date())).toMatchObject({
            status: 400,
            body: { detail: "Backup schedule not found." },
        });
    });

    it("answers the service's refusal as a problem", async () => {
        mocks.findPolicy.mockResolvedValue({ id: "policy-1", appId: "database", kind: "DATABASE_LOGICAL" });
        mocks.deletePolicy.mockRejectedValue(new ServiceException("Backup schedule not found."));
        expect((await call("DELETE", "/apps/database/backup-policies/policy-1")).status).toBe(400);
    });
});

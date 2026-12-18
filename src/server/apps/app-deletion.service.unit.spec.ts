import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
    activeRestore: vi.fn(),
    held: vi.fn(),
    findFirst: vi.fn(),
    findMembership: vi.fn(),
    findSharedConsumers: vi.fn(),
    update: vi.fn(),
    updateMany: vi.fn(),
    findUnique: vi.fn(),
    deleteApp: vi.fn(),
    removePooler: vi.fn(),
    publish: vi.fn(),
    schedules: vi.fn(),
    startSafety: vi.fn(),
    startVolumeBackup: vi.fn(),
    setPublicState: vi.fn(),
    applyPublic: vi.fn(),
    executionModel: vi.fn(),
    signalCompute: vi.fn(),
    resolveAlerts: vi.fn(),
}));

vi.mock("../utils/live-changes.utils", () => ({ liveChanges: { publish: mocks.publish } }));
vi.mock("../adapters/db.client", () => ({
    default: {
        client: {
            restoreRun: { findFirst: mocks.activeRestore },
            app: {
                findFirst: (args: { where?: { OR?: unknown } }) =>
                    args?.where?.OR ? mocks.held(args) : mocks.findFirst(args),
                findMany: vi.fn().mockResolvedValue([]),
                update: mocks.update,
                updateMany: mocks.updateMany,
                findUnique: mocks.findUnique,
            },
            postgresUpgrade: { findUnique: vi.fn().mockResolvedValue(null) },
            stackMember: { findFirst: mocks.findMembership },
            backupPolicy: { findMany: mocks.schedules },
            appVolume: { findMany: mocks.findSharedConsumers, findFirst: vi.fn() },
        },
    },
}));
vi.mock("./app.service", () => ({
    default: { deleteById: mocks.deleteApp, getExtendedForExecution: mocks.executionModel },
}));
vi.mock("./public-database.service", () => ({
    default: { setPublicState: mocks.setPublicState, apply: mocks.applyPublic },
}));
vi.mock("../alerts/alert.service", () => ({ default: { resolveForDeletedApp: mocks.resolveAlerts } }));
vi.mock("../compute/security-policy.service", () => ({ signalCompute: mocks.signalCompute }));
vi.mock("./connection-pooler.service", () => ({ default: { remove: mocks.removePooler } }));
vi.mock("../backups/volume-backup.service", () => ({
    default: { startFinal: mocks.startVolumeBackup },
}));
vi.mock("../backups/backup-execution.service", () => ({ default: { startSafety: mocks.startSafety } }));
vi.mock("../backups/postgres-wal-stream.service", () => ({ default: { remove: vi.fn() } }));

import { ServiceException } from "@/shared/model/service.exception.model";
import appDeletionService, { isLastBackupFailure } from "./app-deletion.service";

describe("AppDeletionService", () => {
    beforeEach(() => {
        vi.clearAllMocks();
        mocks.activeRestore.mockResolvedValue(null);
        mocks.held.mockResolvedValue(null);
        mocks.schedules.mockResolvedValue([]);
        mocks.findFirst.mockResolvedValue({
            environment: { computeId: "compute-1" },
            project: { organizationId: "org-1" },
            appVolumes: [],
            backupPolicies: [],
        });
        mocks.findMembership.mockResolvedValue(null);
        mocks.findSharedConsumers.mockResolvedValue([]);
        mocks.updateMany.mockResolvedValue({ count: 1 });
        mocks.findUnique.mockResolvedValue({
            environmentId: "env-1",
            projectId: "project-1",
            environment: { computeId: "compute-1" },
            project: { organizationId: "org-1" },
            appVolumes: [],
            backupPolicies: [],
        });
    });

    it("refreshes the pages that list the App once its deletion starts", async () => {
        await appDeletionService.deleteById("app-1");

        expect(mocks.publish).toHaveBeenCalledWith({ topic: "app", id: "app-1", projectId: "project-1" });
        expect(mocks.publish).toHaveBeenCalledWith({ topic: "organization", id: "org-1", kind: "apps" });
        expect(mocks.publish).toHaveBeenCalledBefore(mocks.deleteApp);
    });

    it("resolves the App's Alerts as its deletion is asked for, before its rows go", async () => {
        await appDeletionService.deleteById("app-1");

        expect(mocks.resolveAlerts).toHaveBeenCalledExactlyOnceWith("app-1");
        expect(mocks.resolveAlerts).toHaveBeenCalledBefore(mocks.deleteApp);
    });

    it("closes a public database's public access as its deletion is asked for, before its last Backup", async () => {
        mocks.findFirst.mockResolvedValue({
            environment: { computeId: "compute-1" },
            project: { organizationId: "org-1" },
            appVolumes: [],
            backupPolicies: [],
            publicDomain: "pg.compute.example.test",
        });
        mocks.setPublicState.mockResolvedValue({ appType: "POSTGRES", computeId: "compute-1" });
        mocks.executionModel.mockResolvedValue({ id: "app-1" });

        await appDeletionService.deleteById("app-1");

        expect(mocks.setPublicState).toHaveBeenCalledExactlyOnceWith("app-1", false);
        expect(mocks.applyPublic).toHaveBeenCalledExactlyOnceWith({ id: "app-1" });
        expect(mocks.signalCompute).toHaveBeenCalledExactlyOnceWith("compute-1");
        expect(mocks.signalCompute).toHaveBeenCalledBefore(mocks.updateMany);
    });

    it("wakes the App's Servers as its deletion is asked for, so their proxies drop its domains at once", async () => {
        await appDeletionService.deleteById("app-1");

        expect(mocks.signalCompute).toHaveBeenCalledExactlyOnceWith("compute-1");
        expect(mocks.signalCompute).toHaveBeenCalledBefore(mocks.updateMany);
        expect(mocks.signalCompute).toHaveBeenCalledBefore(mocks.deleteApp);
    });

    it("leaves a private App's access alone and deletes it even when closing public access fails", async () => {
        await appDeletionService.deleteById("app-1");
        expect(mocks.setPublicState).not.toHaveBeenCalled();

        vi.spyOn(console, "warn").mockImplementation(() => undefined);
        mocks.findFirst.mockResolvedValue({
            environment: { computeId: "compute-1" },
            project: { organizationId: "org-1" },
            appVolumes: [],
            backupPolicies: [],
            publicDomain: "pg.compute.example.test",
        });
        mocks.setPublicState.mockRejectedValueOnce(new Error("database unavailable"));
        await appDeletionService.deleteById("app-1");
        expect(mocks.deleteApp).toHaveBeenCalledTimes(2);
    });

    it("refreshes them again when the deletion fails, so its reason shows", async () => {
        mocks.deleteApp.mockRejectedValueOnce(new ServiceException("A Restore is still running."));

        await expect(appDeletionService.deleteById("app-1")).rejects.toThrow("A Restore is still running.");

        expect(mocks.publish).toHaveBeenCalledTimes(4);
        expect(mocks.updateMany).toHaveBeenLastCalledWith({
            where: { id: "app-1" },
            data: { deletionStatus: "FAILED", deletionError: "A Restore is still running." },
        });
        const failedAt = mocks.updateMany.mock.invocationCallOrder.at(-1) ?? 0;
        expect(mocks.publish.mock.invocationCallOrder.at(-1)).toBeGreaterThan(failedAt);
    });

    it("refreshes nothing for an App that is already gone", async () => {
        mocks.findUnique.mockResolvedValue(null);

        await appDeletionService.deleteById("app-1");

        expect(mocks.publish).not.toHaveBeenCalled();
        expect(mocks.deleteApp).not.toHaveBeenCalled();
    });

    it("records lifecycle state and completes cleanup", async () => {
        await appDeletionService.deleteById("app-1");

        expect(mocks.update).toHaveBeenCalledWith(
            expect.objectContaining({
                where: { id: "app-1" },
                data: expect.objectContaining({ deletionStatus: "PENDING" }),
            }),
        );
        expect(mocks.updateMany).toHaveBeenCalledWith(
            expect.objectContaining({ data: expect.objectContaining({ deletionStatus: "RUNNING" }) }),
        );
        expect(mocks.deleteApp).toHaveBeenCalledWith("app-1");
        expect(mocks.removePooler).toHaveBeenCalledWith("app-1", "env-1");
    });

    it("keeps a failed deletion visible and retryable without exposing internals", async () => {
        mocks.deleteApp.mockRejectedValueOnce(new Error("Invalid `prisma.app.delete()` invocation in /Volumes/x.js"));
        vi.spyOn(console, "error").mockImplementation(() => undefined);
        const friendly =
            "Fastploy could not finish removing this App. Retry deletion; if it keeps failing, check that its Server is connected.";

        await expect(appDeletionService.deleteById("app-1")).rejects.toThrow(friendly);

        expect(mocks.updateMany).toHaveBeenLastCalledWith({
            where: { id: "app-1" },
            data: { deletionStatus: "FAILED", deletionError: friendly },
        });
    });

    it("passes on a message written for people", async () => {
        mocks.deleteApp.mockRejectedValueOnce(new ServiceException("A Restore is still running."));

        await expect(appDeletionService.deleteById("app-1")).rejects.toThrow("A Restore is still running.");
    });

    it("stops before destructive cleanup when another App consumes owned storage", async () => {
        mocks.findFirst.mockResolvedValueOnce({
            environment: { computeId: "compute-1" },
            project: { organizationId: "org-1" },
            appVolumes: [{ id: "volume-1" }],
            backupPolicies: [],
        });
        mocks.findSharedConsumers.mockResolvedValueOnce([{ app: { name: "Consumer App" } }]);

        await expect(appDeletionService.deleteById("app-1")).rejects.toThrow(
            "This App owns storage shared with Consumer App",
        );

        expect(mocks.update).not.toHaveBeenCalled();
        expect(mocks.deleteApp).not.toHaveBeenCalled();
    });
    it("rejects deletion and retry before cleanup while a Restore retains ownership", async () => {
        mocks.held.mockResolvedValue({ id: "app-1" });
        await expect(appDeletionService.deleteById("app-1")).rejects.toThrow("active Restore");
        await expect(appDeletionService.reconcile("app-1")).rejects.toThrow("active Restore");
        expect(mocks.update).not.toHaveBeenCalled();
        expect(mocks.updateMany).not.toHaveBeenCalled();
        expect(mocks.deleteApp).not.toHaveBeenCalled();
    });

    describe("a last Backup before deleting anything", () => {
        const requestedAt = new Date("2026-10-13T10:00:00Z");
        const schedule = (id: string, kind: string, runs: { status: string }[]) => ({ id, kind, runs });

        beforeEach(() => {
            mocks.findUnique.mockResolvedValue({
                name: "docs",
                environmentId: "env-1",
                projectId: "project-1",
                deletionRequestedAt: requestedAt,
                environment: { computeId: "compute-1" },
                project: { organizationId: "org-1" },
                appVolumes: [],
                backupPolicies: [],
                _count: { deployments: 1 },
            });
        });

        it("skips it for an App never deployed, which holds no data and could not be reached", async () => {
            mocks.findUnique.mockResolvedValue({
                name: "docs",
                environmentId: "env-1",
                projectId: "project-1",
                deletionRequestedAt: requestedAt,
                environment: { computeId: "compute-1" },
                project: { organizationId: "org-1" },
                appVolumes: [],
                backupPolicies: [],
                _count: { deployments: 0 },
            });
            mocks.schedules.mockResolvedValue([
                schedule("database-schedule", "DATABASE_LOGICAL", [{ status: "FAILED" }]),
            ]);

            await appDeletionService.reconcile("app-1");

            expect(mocks.schedules).not.toHaveBeenCalled();
            expect(mocks.deleteApp).toHaveBeenCalledWith("app-1");
        });

        it("starts one on each turned-on schedule, its database's and its Volumes', and deletes nothing yet", async () => {
            mocks.schedules.mockResolvedValue([
                schedule("database-schedule", "DATABASE_LOGICAL", []),
                schedule("volume-schedule", "VOLUME", []),
            ]);

            await appDeletionService.deleteById("app-1");

            expect(mocks.schedules).toHaveBeenCalledWith(
                expect.objectContaining({
                    where: {
                        appId: "app-1",
                        deletedAt: null,
                        enabled: true,
                        OR: [
                            { kind: { not: "VOLUME" } },
                            { volume: { serverId: { not: null }, state: { in: ["READY", "RESIZING"] } } },
                        ],
                    },
                    select: expect.objectContaining({
                        runs: expect.objectContaining({
                            where: { createdAt: { gte: requestedAt }, trigger: { not: "VERIFICATION" } },
                        }),
                    }),
                }),
            );
            expect(mocks.startSafety).toHaveBeenCalledWith("org-1", "database-schedule");
            expect(mocks.startVolumeBackup).toHaveBeenCalledWith("org-1", "volume-schedule");
            expect(mocks.deleteApp).not.toHaveBeenCalled();
            expect(mocks.removePooler).not.toHaveBeenCalled();
            expect(mocks.updateMany).toHaveBeenLastCalledWith({
                where: { id: "app-1", deletionStatus: "RUNNING" },
                data: { deletionStatus: "PENDING", deletionAttempts: { decrement: 1 } },
            });
        });

        it("waits for one still running without starting another", async () => {
            mocks.schedules.mockResolvedValue([
                schedule("database-schedule", "DATABASE_LOGICAL", [{ status: "RUNNING" }]),
            ]);

            await appDeletionService.reconcile("app-1");

            expect(mocks.startSafety).not.toHaveBeenCalled();
            expect(mocks.deleteApp).not.toHaveBeenCalled();
        });

        it("deletes the App once every last Backup completed", async () => {
            mocks.schedules.mockResolvedValue([
                schedule("database-schedule", "POSTGRES_PHYSICAL", [{ status: "COMPLETED" }]),
                schedule("volume-schedule", "VOLUME", [{ status: "COMPLETED" }]),
            ]);

            await appDeletionService.reconcile("app-1");

            expect(mocks.startSafety).not.toHaveBeenCalled();
            expect(mocks.deleteApp).toHaveBeenCalledWith("app-1");
        });

        it.each(["FAILED", "CANCELLED"])("stops the deletion when the last Backup ended %s", async (status) => {
            mocks.schedules.mockResolvedValue([schedule("volume-schedule", "VOLUME", [{ status }])]);
            const message =
                "The Backup taken before deleting docs failed, so nothing of it was deleted. Delete it again to retry, or delete it without a last Backup.";

            await expect(appDeletionService.reconcile("app-1")).rejects.toThrow(message);

            expect(mocks.deleteApp).not.toHaveBeenCalled();
            expect(mocks.updateMany).toHaveBeenLastCalledWith({
                where: { id: "app-1" },
                data: { deletionStatus: "FAILED", deletionError: message },
            });
        });
        it("deletes without a last Backup when asked, as for a database too full to start", async () => {
            mocks.schedules.mockResolvedValue([
                schedule("database-schedule", "DATABASE_LOGICAL", [{ status: "FAILED" }]),
            ]);
            mocks.findUnique.mockResolvedValue({
                name: "docs",
                environmentId: "env-1",
                projectId: "project-1",
                deletionRequestedAt: requestedAt,
                deletionSkipsLastBackup: true,
                environment: { computeId: "compute-1" },
                project: { organizationId: "org-1" },
                appVolumes: [],
                backupPolicies: [],
                _count: { deployments: 1 },
            });

            await appDeletionService.deleteById("app-1", { withoutLastBackup: true });

            expect(mocks.update).toHaveBeenCalledWith(
                expect.objectContaining({ data: expect.objectContaining({ deletionSkipsLastBackup: true }) }),
            );
            expect(mocks.schedules).not.toHaveBeenCalled();
            expect(mocks.startSafety).not.toHaveBeenCalled();
            expect(mocks.deleteApp).toHaveBeenCalledWith("app-1");
        });

        it("tells a failed last Backup from other reasons", () => {
            expect(
                isLastBackupFailure("The Backup taken before deleting docs failed, so nothing of it was deleted."),
            ).toBe(true);
            expect(isLastBackupFailure("Detach the shared Volume first.")).toBe(false);
            expect(isLastBackupFailure(null)).toBe(false);
        });
    });

    it("refuses before anything while a Restore from the App's Backups runs", async () => {
        mocks.activeRestore.mockImplementation(async ({ where }) => (where.artifact ? { id: "restore-1" } : null));

        await expect(appDeletionService.deleteById("app-1")).rejects.toThrow(
            "A Restore from this App's Backups is still running. Delete the App once the Restore ends.",
        );
        await expect(appDeletionService.reconcile("app-1")).rejects.toThrow("A Restore from this App's Backups");

        expect(mocks.activeRestore).toHaveBeenCalledWith({
            where: {
                artifact: { run: { policy: { appId: "app-1" } } },
                status: { in: ["PREPARING", "PENDING", "RUNNING", "FINALIZING", "CANCELLING"] },
            },
            select: { id: true },
        });
        expect(mocks.update).not.toHaveBeenCalled();
        expect(mocks.deleteApp).not.toHaveBeenCalled();
        expect(mocks.removePooler).not.toHaveBeenCalled();
    });
});

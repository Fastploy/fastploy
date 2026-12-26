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
    removeWalStream: vi.fn(),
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
            databaseUpgrade: { findUnique: vi.fn().mockResolvedValue(null) },
            stackMember: { findFirst: mocks.findMembership },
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
vi.mock("../backups/postgres-wal-stream.service", () => ({ default: { remove: mocks.removeWalStream } }));

import { ServiceException } from "@/shared/model/service.exception.model";
import appDeletionService from "./app-deletion.service";

describe("AppDeletionService", () => {
    beforeEach(() => {
        vi.clearAllMocks();
        mocks.activeRestore.mockResolvedValue(null);
        mocks.held.mockResolvedValue(null);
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

    it("closes a public database's public access as its deletion is asked for", async () => {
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

    it("deletes a database at once, with no Backup first, once its WAL streams and pooler are gone", async () => {
        mocks.findUnique.mockResolvedValue({
            environmentId: "env-1",
            projectId: "project-1",
            environment: { computeId: "compute-1" },
            project: { organizationId: "org-1" },
            appVolumes: [],
            backupPolicies: [{ id: "continuous" }],
        });

        await appDeletionService.deleteById("app-1");

        expect(mocks.removeWalStream).toHaveBeenCalledExactlyOnceWith("continuous");
        expect(mocks.removePooler).toHaveBeenCalledBefore(mocks.deleteApp);
        expect(mocks.removeWalStream).toHaveBeenCalledBefore(mocks.deleteApp);
        expect(mocks.deleteApp).toHaveBeenCalledExactlyOnceWith("app-1");
    });

    it("refuses before anything while a restore still needs the App's Backups", async () => {
        mocks.activeRestore.mockResolvedValue({ id: "restore-1" });

        await expect(appDeletionService.deleteById("app-1")).rejects.toThrow(
            "A restore still needs these Backups. Delete them once it ends, or once its database holds new data.",
        );
        await expect(appDeletionService.reconcile("app-1")).rejects.toThrow("A restore still needs these Backups.");

        const policy = { OR: [{ appId: "app-1" }, { volume: { appId: "app-1" } }] };
        expect(mocks.activeRestore).toHaveBeenCalledWith({
            where: {
                OR: [
                    { artifact: { run: { policy } } },
                    { preRestoreArtifact: { run: { policy } } },
                    { preRestoreBackupRun: { policy } },
                ],
                AND: {
                    OR: [
                        { status: { in: ["PREPARING", "PENDING", "RUNNING", "FINALIZING", "CANCELLING"] } },
                        { databaseEmptied: true, targetApp: { deletionStatus: null, id: { not: "app-1" } } },
                    ],
                },
            },
            select: { id: true },
        });
        expect(mocks.update).not.toHaveBeenCalled();
        expect(mocks.deleteApp).not.toHaveBeenCalled();
        expect(mocks.removePooler).not.toHaveBeenCalled();
    });
});

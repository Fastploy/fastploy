const mocks = vi.hoisted(() => ({
    findPolicies: vi.fn(),
    markPolicies: vi.fn(),
    markArtifacts: vi.fn(),
    findRestore: vi.fn(),
    openRuns: vi.fn(),
    cancelRuns: vi.fn(),
    cancelTask: vi.fn(),
    runChanged: vi.fn(),
    removePolicy: vi.fn(),
    recordCleared: vi.fn(),
}));

const tx = {
    backupPolicy: { updateMany: mocks.markPolicies },
    backupArtifact: { updateMany: mocks.markArtifacts },
    restoreRun: { findFirst: mocks.findRestore },
    backupRun: { findMany: mocks.openRuns, updateMany: mocks.cancelRuns },
};

vi.mock("../adapters/db.client", () => ({
    default: {
        client: {
            backupPolicy: { findMany: mocks.findPolicies, updateMany: mocks.recordCleared },
            $transaction: (work: (client: typeof tx) => Promise<unknown>) => work(tx),
        },
    },
}));
vi.mock("../runtime/task.service", () => ({ default: { cancel: mocks.cancelTask } }));
vi.mock("./backup-live.utils", () => ({ backupRunChanged: mocks.runChanged }));
vi.mock("./backup-storage.service", () => ({
    default: { removePolicy: mocks.removePolicy },
    policyPrefix: ({ id }: { id: string }) => `folder/${id}/`,
}));

import backupPolicyRemovalService, { restoresUsing } from "./backup-policy-removal.service";

const policies = [
    { id: "daily", organizationId: "org-1", storageConnectionId: "managed" },
    { id: "volume", organizationId: "org-1", storageConnectionId: "own" },
];
const ids = { in: ["daily", "volume"] };

describe("BackupPolicyRemovalService", () => {
    beforeEach(() => {
        vi.clearAllMocks();
        mocks.findPolicies.mockResolvedValue(policies);
        mocks.findRestore.mockResolvedValue(null);
        mocks.openRuns.mockResolvedValue([]);
        mocks.removePolicy.mockResolvedValue(undefined);
    });

    it("marks the schedules and their Backups deleted, then deletes what their storage holds", async () => {
        await expect(backupPolicyRemovalService.remove({ appId: "app-1" })).resolves.toBe(2);

        expect(mocks.findPolicies).toHaveBeenCalledWith({
            where: { appId: "app-1", deletedAt: null },
            select: { id: true, organizationId: true, storageConnectionId: true },
        });
        expect(mocks.markPolicies).toHaveBeenCalledWith({
            where: { id: ids },
            data: { deletedAt: expect.any(Date), enabled: false },
        });
        expect(mocks.markArtifacts).toHaveBeenCalledWith({
            where: { deletedAt: null, run: { policyId: ids } },
            data: { deletedAt: expect.any(Date), deletionStatus: "COMPLETED", deletionError: null },
        });
        expect(mocks.findRestore).toHaveBeenCalledWith({ where: restoresUsing({ id: ids }), select: { id: true } });
        expect(mocks.markArtifacts).toHaveBeenCalledBefore(mocks.findRestore);
        expect(mocks.removePolicy.mock.calls).toEqual([[policies[0]], [policies[1]]]);
    });

    it("deletes nothing when no live schedule matches", async () => {
        mocks.findPolicies.mockResolvedValue([]);

        await expect(backupPolicyRemovalService.remove({ id: "gone" })).resolves.toBe(0);

        expect(mocks.markPolicies).not.toHaveBeenCalled();
        expect(mocks.removePolicy).not.toHaveBeenCalled();
    });

    it("refuses, deleting nothing in storage, while a restore still needs the Backups", async () => {
        mocks.findRestore.mockResolvedValue({ id: "restore-1" });

        await expect(backupPolicyRemovalService.remove({ appId: "app-1" })).rejects.toThrow(
            "A restore still needs these Backups. Delete them once it ends, or once its database holds new data.",
        );

        expect(mocks.cancelRuns).not.toHaveBeenCalled();
        expect(mocks.removePolicy).not.toHaveBeenCalled();
    });

    it("cancels the Backups still running, and stops their tasks", async () => {
        mocks.openRuns.mockResolvedValue([
            { id: "run-1", taskId: "task-1" },
            { id: "run-2", taskId: null },
        ]);

        await backupPolicyRemovalService.remove({ appId: "app-1" });

        expect(mocks.cancelRuns).toHaveBeenCalledWith({
            where: { id: { in: ["run-1", "run-2"] }, status: { in: ["PENDING", "RUNNING"] } },
            data: {
                status: "CANCELLED",
                activeKey: null,
                errorCode: "CANCELLED_BY_USER",
                errorMessage: "Its schedule was deleted.",
                finishedAt: expect.any(Date),
            },
        });
        expect(mocks.cancelTask.mock.calls).toEqual([["task-1"]]);
        expect(mocks.runChanged.mock.calls).toEqual([["run-1"], ["run-2"]]);
    });

    it("still deletes the schedules when their storage can't be reached, for the daily sweep to finish", async () => {
        const error = vi.spyOn(console, "error").mockImplementation(() => undefined);
        onTestFinished(() => error.mockRestore());
        mocks.removePolicy.mockRejectedValueOnce(new Error("storage unreachable"));

        await expect(backupPolicyRemovalService.remove({ appId: "app-1" })).resolves.toBe(2);

        expect(mocks.removePolicy).toHaveBeenCalledTimes(2);
        expect(error).toHaveBeenCalledWith(
            "[Backups] A deleted schedule's Backups could not be deleted.",
            "daily",
            expect.any(Error),
        );
    });

    it("lets a restore that left a database being deleted empty go, as it needs no Undo", () => {
        expect(restoresUsing({ appId: "app-1" }, "app-1").AND.OR[1]).toEqual({
            databaseEmptied: true,
            targetApp: { deletionStatus: null, id: { not: "app-1" } },
        });
        expect(restoresUsing({ appId: "app-1" }).AND.OR[1]).toEqual({
            databaseEmptied: true,
            targetApp: { deletionStatus: null },
        });
    });

    it("clears own storage daily until it worked, and for a week, not Fastploy Backups'", async () => {
        const now = new Date("2026-12-19T05:30:00Z");
        mocks.findPolicies.mockResolvedValue([policies[1]]);
        mocks.removePolicy.mockRejectedValueOnce(new Error("bucket gone"));
        const error = vi.spyOn(console, "error").mockImplementation(() => undefined);
        onTestFinished(() => error.mockRestore());

        await expect(backupPolicyRemovalService.clearOwnStorage(now)).resolves.toBe(1);

        expect(mocks.findPolicies).toHaveBeenCalledWith({
            where: {
                deletedAt: { not: null },
                OR: [{ storageClearedAt: null }, { deletedAt: { gte: new Date("2026-12-12T05:30:00Z") } }],
                storageConnection: { managed: false, deletedAt: null },
            },
            select: { id: true, organizationId: true, storageConnectionId: true },
        });
        expect(mocks.removePolicy).toHaveBeenCalledWith(policies[1]);
        expect(error).toHaveBeenCalledOnce();
        expect(mocks.recordCleared).toHaveBeenCalledWith({
            where: { id: "volume" },
            data: { storageClearedAt: null, storageProblem: "bucket gone" },
        });
    });

    it("tries once more before a Storage Connection's keys go, and names the folders it could not delete", async () => {
        const error = vi.spyOn(console, "error").mockImplementation(() => undefined);
        onTestFinished(() => error.mockRestore());
        mocks.removePolicy.mockRejectedValueOnce(new Error("Access Denied"));

        await expect(backupPolicyRemovalService.clearBeforeDeletion({ storageConnectionId: "own" })).resolves.toEqual([
            "folder/daily/",
        ]);

        expect(mocks.recordCleared).toHaveBeenLastCalledWith({
            where: { id: "volume" },
            data: { storageClearedAt: expect.any(Date), storageProblem: null },
        });
    });
});

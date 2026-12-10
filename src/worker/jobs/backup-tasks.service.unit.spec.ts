const mocks = vi.hoisted(() => ({
    findRun: vi.fn(),
    findVerification: vi.fn(),
    findRestore: vi.fn(),
    findUpgrade: vi.fn(),
    run: { reconcile: vi.fn(), reconcileOpen: vi.fn() },
    verification: { reconcile: vi.fn(), reconcileOpen: vi.fn() },
    restore: { reconcile: vi.fn(), reconcileOpen: vi.fn() },
    volumeRestore: { reconcile: vi.fn(), reconcileOpen: vi.fn() },
    upgrade: { reconcile: vi.fn() },
}));

vi.mock("@/server/adapters/db.client", () => ({
    default: {
        client: {
            backupRun: { findFirst: mocks.findRun },
            backupVerification: { findFirst: mocks.findVerification },
            restoreRun: { findFirst: mocks.findRestore },
            postgresUpgrade: { findFirst: mocks.findUpgrade },
        },
    },
}));
vi.mock("@/server/apps/postgres-upgrade.service", () => ({ default: mocks.upgrade }));
vi.mock("@/server/backups/backup-run-reconciler.service", () => ({ default: mocks.run }));
vi.mock("@/server/backups/backup-verification-reconciler.service", () => ({ default: mocks.verification }));
vi.mock("@/server/backups/restore-run-reconciler.service", () => ({ default: mocks.restore }));
vi.mock("@/server/backups/volume-restore.service", () => ({ default: mocks.volumeRestore }));

import backupTasksService from "./backup-tasks.service";

beforeEach(() => {
    vi.resetAllMocks();
    mocks.findRun.mockResolvedValue(null);
    mocks.findVerification.mockResolvedValue(null);
    mocks.findRestore.mockResolvedValue(null);
    mocks.findUpgrade.mockResolvedValue(null);
});

it("records a task that ended on the Backup, Test restore or restore it ran", async () => {
    mocks.findVerification.mockResolvedValue({ id: "verification-1" });

    await backupTasksService.recordEnded("task-1");

    for (const find of [mocks.findRun, mocks.findVerification])
        expect(find).toHaveBeenCalledWith({ where: { taskId: "task-1" }, select: { id: true } });
    expect(mocks.findRestore).toHaveBeenCalledWith({
        where: { taskId: "task-1" },
        select: { id: true, volumePhase: true },
    });
    expect(mocks.verification.reconcile).toHaveBeenCalledWith("verification-1");
    expect(mocks.run.reconcile).not.toHaveBeenCalled();
    expect(mocks.restore.reconcile).not.toHaveBeenCalled();
});

it("records a Volume restore's task on the Volume restore, a database's on its restore", async () => {
    mocks.findRestore.mockResolvedValueOnce({ id: "volume-restore", volumePhase: "RESTORING" });
    await backupTasksService.recordEnded("task-1");
    expect(mocks.volumeRestore.reconcile).toHaveBeenCalledWith("volume-restore");
    expect(mocks.restore.reconcile).not.toHaveBeenCalled();

    mocks.findRestore.mockResolvedValueOnce({ id: "database-restore", volumePhase: null });
    await backupTasksService.recordEnded("task-2");
    expect(mocks.restore.reconcile).toHaveBeenCalledWith("database-restore");
});

it("records a PostgreSQL upgrade's task on the upgrade", async () => {
    mocks.findUpgrade.mockResolvedValue({ id: "upgrade-1" });

    await backupTasksService.recordEnded("task-1");

    expect(mocks.upgrade.reconcile).toHaveBeenCalledExactlyOnceWith("upgrade-1");
});

it("ignores a task no Backup, Test restore, restore or upgrade ran, as after it was pruned", async () => {
    await backupTasksService.recordEnded("task-gone");

    for (const reconciler of [mocks.run, mocks.verification, mocks.restore, mocks.volumeRestore, mocks.upgrade])
        expect(reconciler.reconcile).not.toHaveBeenCalled();
});

it("reconciles every open Backup, Test restore and restore on the minute tick", async () => {
    await backupTasksService.reconcileOpen();

    for (const reconciler of [mocks.run, mocks.verification, mocks.restore, mocks.volumeRestore])
        expect(reconciler.reconcileOpen).toHaveBeenCalledOnce();
});

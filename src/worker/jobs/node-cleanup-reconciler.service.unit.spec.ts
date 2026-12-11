const mocks = vi.hoisted(() => ({
    advanceDrains: vi.fn(),
    deliverWaiting: vi.fn(),
    reconcileCompletedTasks: vi.fn(),
    scheduleJob: vi.fn(),
}));
vi.mock("@/server/compute/compute-decommission.service", () => ({
    default: {
        advanceDrains: mocks.advanceDrains,
        deliverWaiting: mocks.deliverWaiting,
        reconcileCompletedTasks: mocks.reconcileCompletedTasks,
    },
}));
vi.mock("./schedule.service", () => ({ default: { scheduleJob: mocks.scheduleJob } }));

import nodeCleanupReconcilerService from "./node-cleanup-reconciler.service";

beforeEach(() => {
    vi.resetAllMocks();
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    mocks.advanceDrains.mockResolvedValue(undefined);
    mocks.deliverWaiting.mockResolvedValue(undefined);
    mocks.reconcileCompletedTasks.mockResolvedValue(undefined);
});

it("schedules the reconciler, whose run moves drains on, then finishes Server cleanups", async () => {
    nodeCleanupReconcilerService.configure();

    expect(mocks.scheduleJob).toHaveBeenCalledWith(
        "node-cleanup-reconciler",
        "*/15 * * * * *",
        expect.any(Function),
        300_000,
    );
    const [job] = mocks.scheduleJob.mock.calls;
    assert.isDefined(job);
    await job[2]();
    expect(mocks.advanceDrains).toHaveBeenCalledOnce();
    expect(mocks.deliverWaiting).toHaveBeenCalledOnce();
    expect(mocks.reconcileCompletedTasks).toHaveBeenCalledOnce();
    expect(mocks.advanceDrains.mock.invocationCallOrder[0]).toBeLessThan(
        mocks.reconcileCompletedTasks.mock.invocationCallOrder[0] ?? 0,
    );
});

it("logs a failed drain pass or Server cleanup instead of failing the job", async () => {
    mocks.advanceDrains.mockRejectedValue(new Error("db down"));
    mocks.deliverWaiting.mockRejectedValue(new Error("db down"));
    mocks.reconcileCompletedTasks.mockRejectedValue(new Error("db down"));

    await expect(nodeCleanupReconcilerService.reconcile()).resolves.toBeUndefined();

    expect(console.error).toHaveBeenCalledWith("Drains of Servers being removed did not advance:", expect.any(Error));
    expect(console.error).toHaveBeenCalledWith("Cleanups of Servers were not sent:", expect.any(Error));
    expect(console.error).toHaveBeenCalledWith("Completed Server cleanup reconciliation failed:", expect.any(Error));
});

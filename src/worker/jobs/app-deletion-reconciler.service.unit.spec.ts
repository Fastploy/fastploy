const mocks = vi.hoisted(() => ({
    findMany: vi.fn(),
    updateMany: vi.fn(),
    reconcileApp: vi.fn(),
    appLogs: vi.fn(),
    deploymentLogs: vi.fn(),
    expiredLogs: vi.fn(),
    scheduleJob: vi.fn(),
    continueVolumes: vi.fn(),
    continueProjects: vi.fn(),
    continueEnvironments: vi.fn(),
    reconcilePreviews: vi.fn(),
}));
vi.mock("@/server/adapters/db.client", () => ({
    default: { client: { app: { findMany: mocks.findMany, updateMany: mocks.updateMany } } },
}));
vi.mock("@/server/apps/app-deletion.service", () => ({
    default: { reconcile: mocks.reconcileApp },
    MAX_DELETION_ATTEMPTS: 5,
}));
vi.mock("@/server/apps/volume-removal.service", () => ({ default: { continueRemovals: mocks.continueVolumes } }));
vi.mock("@/server/deployments/deployment-logs.service", () => ({
    default: { deleteLogsForMissingApps: mocks.deploymentLogs, deleteLogsPastRetention: mocks.expiredLogs },
}));
vi.mock("@/server/apps/app-logs.service", () => ({ default: { deleteLogsForMissingApps: mocks.appLogs } }));
vi.mock("./schedule.service", () => ({ default: { scheduleJob: mocks.scheduleJob } }));
vi.mock("@/server/projects/project.service", () => ({ default: { continueDeletions: mocks.continueProjects } }));
vi.mock("@/server/projects/environment.service", () => ({
    default: { continueDeletions: mocks.continueEnvironments },
}));
vi.mock("@/server/stacks/file/environment-preview.service", () => ({
    default: { reconcile: mocks.reconcilePreviews },
}));

import appDeletionReconcilerService from "./app-deletion-reconciler.service";

beforeEach(() => {
    vi.resetAllMocks();
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    mocks.findMany.mockResolvedValue([]);
    mocks.expiredLogs.mockResolvedValue(undefined);
});

it("deletes every waiting App and keeps going when one fails, saying why in one line", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    mocks.findMany.mockResolvedValueOnce([{ id: "app-live" }]).mockResolvedValueOnce([
        { id: "a", projectId: "shop", appVolumes: [] },
        { id: "b", projectId: "shop", appVolumes: [] },
    ]);
    mocks.reconcileApp.mockRejectedValueOnce(new Error("The Backup taken before deleting docs failed."));

    await appDeletionReconcilerService.reconcile();

    expect(mocks.appLogs).toHaveBeenCalledWith(new Set(["app-live"]));
    expect(mocks.deploymentLogs).toHaveBeenCalledWith(new Set(["app-live"]));
    expect(mocks.expiredLogs).toHaveBeenCalledOnce();
    expect(mocks.findMany.mock.calls[1]?.[0]).toEqual({
        where: { deletionStatus: { in: ["PENDING", "FAILED"] }, deletionAttempts: { lt: 5 } },
        select: {
            id: true,
            projectId: true,
            appVolumes: { where: { sharedVolumes: { some: {} } }, select: { id: true } },
        },
        orderBy: { deletionRequestedAt: "asc" },
    });
    expect(mocks.reconcileApp.mock.calls).toEqual([["a"], ["b"]]);
    expect(console.warn).toHaveBeenCalledWith(
        "App a deletion will retry: The Backup taken before deleting docs failed.",
    );
    expect(console.error).not.toHaveBeenCalled();
    // Then Volumes waiting for their last Backup, and Projects and Environments being deleted pick up new Apps, and go once their last App has.
    expect(mocks.continueVolumes).toHaveBeenCalledAfter(mocks.reconcileApp);
    expect(mocks.continueProjects).toHaveBeenCalledAfter(mocks.reconcileApp);
    expect(mocks.continueEnvironments).toHaveBeenCalledAfter(mocks.continueProjects);
});

it("deletes a Project's Apps side by side, and an App whose Volume others mount after them", async () => {
    const slow = Promise.withResolvers<void>();
    mocks.findMany.mockResolvedValueOnce([]).mockResolvedValueOnce([
        { id: "shop-consumer", projectId: "shop", appVolumes: [] },
        { id: "shop-owner", projectId: "shop", appVolumes: [{ id: "volume" }] },
        { id: "shop-web", projectId: "shop", appVolumes: [] },
        { id: "blog-web", projectId: "blog", appVolumes: [] },
    ]);
    mocks.reconcileApp.mockImplementation((id: string) => (id === "shop-consumer" ? slow.promise : undefined));

    const run = appDeletionReconcilerService.reconcile();
    await vi.waitFor(() => expect(mocks.reconcileApp).toHaveBeenCalledWith("blog-web"));
    // The Shop's other App does not wait for the consumer; the owner does, since it refuses while mounted.
    expect(mocks.reconcileApp).toHaveBeenCalledWith("shop-web");
    expect(mocks.reconcileApp).not.toHaveBeenCalledWith("shop-owner");

    slow.resolve();
    await run;
    expect(mocks.reconcileApp).toHaveBeenLastCalledWith("shop-owner");
});

it("runs once at a time, and once more for Apps marked during a run", async () => {
    const release = Promise.withResolvers<void>();
    mocks.continueProjects.mockReturnValueOnce(release.promise);

    const first = appDeletionReconcilerService.reconcile();
    await vi.waitFor(() => expect(mocks.continueProjects).toHaveBeenCalledTimes(1));
    // Two kicks during the run make one more run, not two runs at once, and wait for it, so the scheduler sees
    // a run that hangs.
    const kicks = [appDeletionReconcilerService.reconcile(), appDeletionReconcilerService.reconcile()];
    for (const kick of kicks) expect(kick).toBe(first);
    expect(mocks.continueProjects).toHaveBeenCalledTimes(1);

    release.resolve();
    await first;
    expect(mocks.continueProjects).toHaveBeenCalledTimes(2);

    await appDeletionReconcilerService.reconcile();
    expect(mocks.continueProjects).toHaveBeenCalledTimes(3);
});

it("logs a failed reconciliation instead of rejecting the cron callback", async () => {
    mocks.findMany.mockRejectedValue(new Error("db down"));

    appDeletionReconcilerService.configure();
    await vi.waitFor(() => expect(console.error).toHaveBeenCalled());
    const [deletionJob, previewJobCall] = mocks.scheduleJob.mock.calls;
    assert.isDefined(deletionJob);
    assert.isDefined(previewJobCall);
    const [name, cron, callback, maxRunMs] = deletionJob;

    expect([name, cron, maxRunMs]).toEqual(["app-deletion-reconciler", "* * * * *", 1_800_000]);
    await expect(callback()).resolves.toBeUndefined();
    const [previewJob, previewCron, previewCallback] = previewJobCall;
    expect([previewJob, previewCron]).toEqual(["environment-previews", "*/15 * * * *"]);
    await previewCallback();
    expect(mocks.reconcilePreviews).toHaveBeenCalledOnce();
    expect(console.error).toHaveBeenCalledWith("App cleanup reconciliation failed:", expect.any(Error));
    expect(mocks.reconcileApp).not.toHaveBeenCalled();
});

it("deletes waiting Apps when deleting expired Deployment logs fails", async () => {
    const failure = new Error("db busy");
    mocks.expiredLogs.mockRejectedValue(failure);
    mocks.findMany.mockResolvedValueOnce([]).mockResolvedValueOnce([{ id: "a", projectId: "shop", appVolumes: [] }]);

    await appDeletionReconcilerService.reconcile();

    expect(mocks.reconcileApp).toHaveBeenCalledWith("a");
    expect(console.error).toHaveBeenCalledWith("Expired Deployment logs were not deleted:", failure);
});

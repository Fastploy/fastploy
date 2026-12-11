const mocks = vi.hoisted(() => ({
    startDueWindows: vi.fn(),
    sendRestartNotices: vi.fn(),
    advanceRuns: vi.fn(),
    advanceMaintenance: vi.fn(),
    scheduleJob: vi.fn(),
    cancelJob: vi.fn(),
}));
vi.mock("@/server/compute/system-update.service", () => ({
    default: {
        startDueWindows: mocks.startDueWindows,
        sendRestartNotices: mocks.sendRestartNotices,
        advanceRuns: mocks.advanceRuns,
    },
}));
vi.mock("@/server/compute/maintenance.service", () => ({ default: { advance: mocks.advanceMaintenance } }));
vi.mock("./schedule.service", () => ({ default: { scheduleJob: mocks.scheduleJob, cancelJob: mocks.cancelJob } }));

import systemUpdateRunnerService from "./system-update-runner.service";

beforeEach(() => vi.clearAllMocks());

it("starts windows, sends notices, then advances System updates and Fastploy OS updates every 30 seconds", async () => {
    const order: string[] = [];
    mocks.startDueWindows.mockImplementation(async () => order.push("windows"));
    mocks.sendRestartNotices.mockImplementation(async () => order.push("notices"));
    mocks.advanceRuns.mockImplementation(async () => order.push("advance"));
    mocks.advanceMaintenance.mockImplementation(async () => order.push("maintenance"));

    systemUpdateRunnerService.configure();
    expect(mocks.cancelJob).toHaveBeenCalledWith("system-update-runner");
    expect(mocks.scheduleJob).toHaveBeenCalledWith(
        "system-update-runner",
        "*/30 * * * * *",
        expect.any(Function),
        7_200_000,
    );
    const [job] = mocks.scheduleJob.mock.calls;
    assert.isDefined(job);
    await job[2]();

    expect(order).toEqual(["windows", "notices", "advance", "maintenance"]);

    // One that fails stops none after it.
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    mocks.startDueWindows.mockRejectedValue(new Error("database unavailable"));
    await job[2]();
    expect(order.slice(4)).toEqual(["notices", "advance", "maintenance"]);
    vi.restoreAllMocks();
});

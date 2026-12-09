const mocks = vi.hoisted(() => ({
    scanDue: vi.fn(),
    expireUnconnected: vi.fn(),
    deleteExpiredRules: vi.fn(),
    expireRemovals: vi.fn(),
    scheduleJob: vi.fn(),
    cancelJob: vi.fn(),
}));
vi.mock("@/server/compute/exposure-scan.service", () => ({ default: { scanDue: mocks.scanDue } }));
vi.mock("@/server/compute/security-policy.service", () => ({
    default: { deleteExpiredRules: mocks.deleteExpiredRules },
}));
vi.mock("@/server/compute/server-terminal.service", () => ({
    default: { expireUnconnected: mocks.expireUnconnected },
}));
vi.mock("@/server/compute/server-access.service", () => ({ default: { expireRemovals: mocks.expireRemovals } }));
vi.mock("./schedule.service", () => ({ default: { scheduleJob: mocks.scheduleJob, cancelJob: mocks.cancelJob } }));

import serverSecurityMonitorService from "./server-security-monitor.service";

beforeEach(() => vi.clearAllMocks());

it("ends unconnected terminal sessions, deletes closed temporary rules, gives up key removals and scans every minute, replacing a job scheduled before", async () => {
    mocks.scanDue.mockResolvedValue(undefined);
    serverSecurityMonitorService.configure();

    expect(mocks.cancelJob).toHaveBeenCalledWith("server-exposure-scan");
    expect(mocks.scheduleJob).toHaveBeenCalledWith("server-exposure-scan", "* * * * *", expect.any(Function), 600_000);
    const [job] = mocks.scheduleJob.mock.calls;
    assert.isDefined(job);
    await job[2]();
    expect(mocks.expireUnconnected).toHaveBeenCalledTimes(1);
    expect(mocks.deleteExpiredRules).toHaveBeenCalledTimes(1);
    expect(mocks.expireRemovals).toHaveBeenCalledTimes(1);
    expect(mocks.scanDue).toHaveBeenCalledTimes(1);
});

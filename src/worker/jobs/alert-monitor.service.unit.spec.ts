const mocks = vi.hoisted(() => ({
    cancelJob: vi.fn(),
    scheduleJob: vi.fn(),
    checkRecords: vi.fn(),
    checkVolumes: vi.fn(),
    sendDue: vi.fn(),
    checkUsage: vi.fn(),
    sweepRuns: vi.fn(),
}));
vi.mock("./schedule.service", () => ({ default: { cancelJob: mocks.cancelJob, scheduleJob: mocks.scheduleJob } }));
vi.mock("@/server/alerts/alert-detection.service", () => ({
    default: {
        checkRecords: mocks.checkRecords,
        checkVolumes: mocks.checkVolumes,
    },
}));
vi.mock("@/server/alerts/alert-delivery.service", () => ({ default: { sendDue: mocks.sendDue } }));
vi.mock("@/server/alerts/usage-alert.service", () => ({ default: { check: mocks.checkUsage } }));
vi.mock("@/server/jobs/app-job-run.service", () => ({ default: { sweep: mocks.sweepRuns } }));

import alertMonitorService from "./alert-monitor.service";

function job(name: string) {
    const call = mocks.scheduleJob.mock.calls.find(([scheduled]) => scheduled === name);
    if (!call) throw new Error(`${name} is not scheduled.`);
    return call[2] as () => Promise<void>;
}

describe("AlertMonitorService", () => {
    beforeEach(() => {
        vi.clearAllMocks();
        alertMonitorService.configure();
    });

    it("checks records, job runs, usage and sends every minute, and Volumes every fifteen minutes", async () => {
        expect(mocks.scheduleJob.mock.calls.map(([name, cron, , maxRunMs]) => [name, cron, maxRunMs])).toEqual([
            ["alerts-check", "* * * * *", 300_000],
            ["alerts-volumes", "*/15 * * * *", 900_000],
            ["job-runs", "15 * * * * *", 300_000],
            ["alerts-usage", "30 * * * * *", 120_000],
        ]);
        expect(mocks.cancelJob).toHaveBeenCalledTimes(4);

        await job("alerts-check")();
        expect(mocks.checkRecords).toHaveBeenCalledOnce();
        expect(mocks.sendDue).toHaveBeenCalledOnce();
        await job("alerts-volumes")();
        expect(mocks.checkVolumes).toHaveBeenCalledOnce();
        await job("alerts-usage")();
        expect(mocks.checkUsage).toHaveBeenCalledOnce();
        await job("job-runs")();
        expect(mocks.sweepRuns).toHaveBeenCalledOnce();
    });
});

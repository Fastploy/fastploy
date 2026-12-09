const mocks = vi.hoisted(() => ({
    scheduleJob: vi.fn(),
    cancelJob: vi.fn(),
    collect: vi.fn(),
    rollUp: vi.fn(),
    prune: vi.fn(),
}));
vi.mock("./schedule.service", () => ({ default: { scheduleJob: mocks.scheduleJob, cancelJob: mocks.cancelJob } }));
vi.mock("@/server/metrics/metrics-history.service", () => ({
    default: { collect: mocks.collect, rollUp: mocks.rollUp, prune: mocks.prune },
}));

import metricsCollectorService from "./metrics-collector.service";

it("collects every minute, rolls up a minute after every fifth, and prunes hourly", async () => {
    metricsCollectorService.configure();
    expect(mocks.cancelJob.mock.calls.map(([name]) => name)).toEqual([
        "metrics-collect",
        "metrics-roll-up",
        "metrics-prune",
    ]);
    expect(mocks.scheduleJob.mock.calls.map(([name, cron, , maxRunMs]) => [name, cron, maxRunMs])).toEqual([
        ["metrics-collect", "* * * * *", 120_000],
        ["metrics-roll-up", "1-59/5 * * * *", 300_000],
        ["metrics-prune", "17 * * * *", 1_800_000],
    ]);
    for (const [, , job] of mocks.scheduleJob.mock.calls) await job();
    expect(mocks.collect).toHaveBeenCalledOnce();
    expect(mocks.rollUp).toHaveBeenCalledOnce();
    expect(mocks.prune).toHaveBeenCalledOnce();
});

import scheduleService from "./schedule.service";

/** Fires a cron job's turn the way node-schedule does on its cron. */
function fire(jobName: string) {
    const job = scheduleService.schedule.scheduledJobs[jobName];
    if (!job) throw new Error(`No job named ${jobName} is scheduled.`);
    return job.invoke() as unknown as Promise<void>;
}

describe("ScheduleService", () => {
    beforeEach(() => vi.spyOn(console, "log").mockImplementation(() => undefined));
    afterEach(() => {
        scheduleService.cancelAllJobs();
        vi.useRealTimers();
        vi.restoreAllMocks();
    });

    it("skips a turn while the last run goes on, and runs again once it ends", async () => {
        const run = Promise.withResolvers<void>();
        const callback = vi.fn().mockReturnValueOnce(run.promise).mockResolvedValue(undefined);
        scheduleService.scheduleJob("test-skip", "0 0 1 1 *", callback);

        const first = fire("test-skip");
        await fire("test-skip");
        expect(callback).toHaveBeenCalledOnce();

        run.resolve();
        await first;
        await fire("test-skip");
        expect(callback).toHaveBeenCalledTimes(2);
    });

    it("waits for the runs under way before a stopped worker starts again, at most as long as it is given", async () => {
        const run = Promise.withResolvers<void>();
        scheduleService.scheduleJob("test-idle", "0 0 1 1 *", () => run.promise);
        const running = fire("test-idle");
        scheduleService.cancelAllJobs();

        let idle = false;
        const waiting = scheduleService.whenIdle(60_000).then(() => {
            idle = true;
        });
        await new Promise((resolve) => setTimeout(resolve, 250));
        expect(idle).toBe(false);
        run.resolve();
        await running;
        await waiting;
        expect(idle).toBe(true);

        const hung = Promise.withResolvers<void>();
        scheduleService.scheduleJob("test-hung", "0 0 1 1 *", () => hung.promise);
        void fire("test-hung");
        const started = Date.now();
        await scheduleService.whenIdle(300);
        expect(Date.now() - started).toBeGreaterThanOrEqual(290);
        hung.resolve();
    });

    it("logs a failed run without rejecting, and keeps the job", async () => {
        const error = vi.spyOn(console, "error").mockImplementation(() => undefined);
        const failure = new Error("database down");
        const callback = vi.fn().mockRejectedValueOnce(failure).mockResolvedValue(undefined);
        scheduleService.scheduleJob("test-fail", "0 0 1 1 *", callback);

        await expect(fire("test-fail")).resolves.toBeUndefined();
        expect(error).toHaveBeenCalledWith("[ScheduleService] Job test-fail failed.", failure);
        await fire("test-fail");
        expect(callback).toHaveBeenCalledTimes(2);
    });

    it("reports a run that never ends as overdue past its limit and logs each skipped turn", async () => {
        vi.useFakeTimers({ now: new Date("2026-10-13T00:00:00Z"), toFake: ["Date"] });
        const error = vi.spyOn(console, "error").mockImplementation(() => undefined);
        scheduleService.scheduleJob("test-hang", "0 0 1 1 *", () => new Promise<void>(() => undefined), 60_000);
        scheduleService.scheduleJob("test-unlimited", "0 0 1 1 *", () => new Promise<void>(() => undefined));
        void fire("test-hang");
        void fire("test-unlimited");

        vi.setSystemTime(new Date("2026-10-13T00:01:00Z"));
        await fire("test-hang");
        expect(scheduleService.overdueJobs()).toEqual([]);
        expect(error).not.toHaveBeenCalled();

        vi.setSystemTime(new Date("2026-10-13T00:03:00Z"));
        await fire("test-hang");
        expect(scheduleService.overdueJobs()).toEqual(["test-hang"]);
        expect(error).toHaveBeenCalledWith(
            "[ScheduleService] Job test-hang has run for 180 s, past its 60 s limit; skipping this turn.",
        );
    });
});

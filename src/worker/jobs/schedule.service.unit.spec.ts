import scheduleService from "./schedule.service";

/** Gives a cron job its turn now. */
function fire(jobName: string) {
    const job = scheduleService.jobs.get(jobName);
    if (!job) throw new Error(`No job named ${jobName} is scheduled.`);
    return job.run(new Date());
}

describe("ScheduleService", () => {
    beforeEach(() => vi.spyOn(console, "log").mockImplementation(() => undefined));
    afterEach(() => {
        scheduleService.cancelAllJobs();
        vi.useRealTimers();
        vi.restoreAllMocks();
    });

    it("runs a job at each slot of its schedule, in UTC and once a slot, until it is cancelled", async () => {
        vi.useFakeTimers({ now: new Date("2026-10-13T00:00:05Z") });
        const slots: string[] = [];
        const record = (slot: Date) => void slots.push(slot.toISOString());
        scheduleService.scheduleJob("test-seconds", "*/10 * * * * *", record);

        await vi.advanceTimersByTimeAsync(25_000);
        expect(slots).toEqual(["2026-10-13T00:00:10.000Z", "2026-10-13T00:00:20.000Z", "2026-10-13T00:00:30.000Z"]);

        scheduleService.cancelJob("test-seconds");
        await vi.advanceTimersByTimeAsync(60_000);
        expect(slots).toHaveLength(3);
    });

    it("never gives a slot twice when its timer fires early", async () => {
        vi.useFakeTimers({ now: new Date("2026-10-13T00:00:05Z") });
        const callback = vi.fn();
        scheduleService.scheduleJob("test-early", "*/10 * * * * *", callback);

        await vi.advanceTimersByTimeAsync(4_990);
        vi.setSystemTime(new Date("2026-10-13T00:00:09.980Z"));
        await vi.advanceTimersByTimeAsync(5_000);

        expect(callback).toHaveBeenCalledOnce();
    });

    it("waits for a slot further off than one timer takes", async () => {
        vi.useFakeTimers({ now: new Date("2026-10-13T00:00:00Z") });
        const callback = vi.fn();
        scheduleService.scheduleJob("test-yearly", "0 0 1 1 *", callback);

        await vi.advanceTimersByTimeAsync(Date.parse("2026-12-31T23:59:59Z") - Date.now());
        expect(callback).not.toHaveBeenCalled();
        await vi.advanceTimersByTimeAsync(30_000);
        expect(callback).toHaveBeenCalledExactlyOnceWith(new Date("2027-01-01T00:00:00Z"));
    });

    it("spreads the jobs of one minute over its first half, each at the same second every time", async () => {
        vi.useFakeTimers({ now: new Date("2026-10-13T00:00:59Z") });
        const names = ["agent-sessions", "server-mesh", "compute-registry", "runtime-deployments"];
        const starts: string[] = [];
        for (const name of names)
            scheduleService.scheduleJob(name, "* * * * *", (slot) => {
                starts.push(`${name} ${slot.toISOString().slice(14, 19)} ${new Date().getSeconds()}`);
            });

        await vi.advanceTimersByTimeAsync(2 * 60_000);

        const secondsAt = (slot: string) =>
            names.map((name) => Number(starts.find((start) => start.startsWith(`${name} ${slot}`))?.split(" ")[2]));
        expect(secondsAt("01:00")).toEqual([8, 19, 1, 20]);
        expect(secondsAt("02:00")).toEqual(secondsAt("01:00"));
    });

    it("keeps the turn of a job scheduled again between its slot and its start", async () => {
        vi.useFakeTimers({ now: new Date("2026-10-13T02:59:59Z") });
        const callback = vi.fn();
        const schedule = () => scheduleService.scheduleJob("backup-policy-1", "0 3 * * *", callback);
        schedule();
        await vi.advanceTimersByTimeAsync(1_500);
        expect(callback).not.toHaveBeenCalled();

        schedule();
        await vi.advanceTimersByTimeAsync(30_000);
        schedule();
        await vi.advanceTimersByTimeAsync(60_000);

        expect(callback).toHaveBeenCalledExactlyOnceWith(new Date("2026-10-13T03:00:00Z"));
    });

    it("logs a schedule it cannot read and drops its job, also the one it replaces", () => {
        const logged = vi.spyOn(console, "error").mockImplementation(() => undefined);
        scheduleService.scheduleJob("test-invalid", "0 0 1 1 *", vi.fn());
        scheduleService.scheduleJob("test-invalid", "not a schedule", vi.fn());

        expect(scheduleService.getAllJobs()).not.toContain("test-invalid");
        expect(logged).toHaveBeenCalledOnce();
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

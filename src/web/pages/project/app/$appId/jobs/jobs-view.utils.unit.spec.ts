import { APP_JOB_RUN_STATUSES, type AppJobRun } from "@/shared/model/app-job.model";
import { canCancel, lastRuns, needsRefresh, runDuration, runSource, runStatus } from "./jobs-view.utils";

const run = (overrides: Partial<AppJobRun>): AppJobRun => ({
    id: "run-1",
    trigger: "PERSON" as const,
    command: "node cleanup.js",
    status: "SUCCEEDED",
    startedAt: new Date("2026-09-24T03:00:00Z"),
    ...overrides,
});
const jobs = [{ id: "job-1", name: "Nightly cleanup" }];

it("names what started a run", () => {
    expect(runSource(run({}), jobs)).toBe("Command");
    expect(runSource(run({ cronJobId: "job-1", trigger: "SCHEDULE" as const }), jobs)).toBe("Nightly cleanup");
    expect(runSource(run({ cronJobId: "job-1" }), jobs)).toBe("Nightly cleanup · Run now");
    expect(runSource(run({ cronJobId: "gone", trigger: "SCHEDULE" as const }), jobs)).toBe("Deleted cron job");
});

it("finds each cron job's newest run", () => {
    const newest = run({ id: "new", cronJobId: "job-1" });
    const last = lastRuns([run({ id: "command" }), newest, run({ id: "old", cronJobId: "job-1" })]);
    expect([...last.entries()]).toEqual([["job-1", newest]]);
});

it("measures a run to its end, or to now while it runs", () => {
    expect(runDuration(run({ finishedAt: new Date("2026-09-24T03:02:05Z") }))).toBe("2m 5s");
    expect(runDuration(run({ status: "RUNNING" }), new Date("2026-09-24T03:00:42Z").getTime())).toBe("42s");
});

it("keeps asking while a run goes on or a started run has not shown up yet", () => {
    expect(needsRefresh([run({})])).toBe(false);
    expect(needsRefresh([run({ status: "RUNNING" })])).toBe(true);
    expect(needsRefresh([run({})], "run-2")).toBe(true);
    expect(needsRefresh([run({})], "run-1")).toBe(false);
});

it("names run states with the run words, Cancelling until its Server says how it ended", () => {
    const cancelRequestedAt = new Date("2026-09-24T03:01:00Z");
    expect(APP_JOB_RUN_STATUSES.map((status) => runStatus(run({ status })).label)).toEqual([
        "Running",
        "Done",
        "Failed",
        "Cancelled",
        "Skipped",
    ]);
    expect(runStatus(run({ status: "RUNNING", cancelRequestedAt }))).toMatchObject({ label: "Cancelling", busy: true });
    // It ended on its own before the cancellation reached it.
    expect(runStatus(run({ cancelRequestedAt })).label).toBe("Done");
    expect(runStatus(run({ status: "CANCELLED", cancelRequestedAt }))).toEqual({ label: "Cancelled", tone: "neutral" });
});

it("offers to cancel only a run that goes on and is not being cancelled", () => {
    expect(canCancel(run({ status: "RUNNING" }))).toBe(true);
    expect(canCancel(run({ status: "RUNNING", cancelRequestedAt: new Date() }))).toBe(false);
    expect(canCancel(run({}))).toBe(false);
});

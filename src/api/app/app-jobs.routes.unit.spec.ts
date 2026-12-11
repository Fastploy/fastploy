const mocks = vi.hoisted(() => ({
    resolve: vi.fn(),
    findJob: vi.fn(),
    view: vi.fn(),
    save: vi.fn(),
    setEnabled: vi.fn(),
    remove: vi.fn(),
    runNow: vi.fn(),
    runCommand: vi.fn(),
    output: vi.fn(),
    cancel: vi.fn(),
}));
vi.mock("@/api/resolvers", () => ({ resolve: mocks.resolve }));
vi.mock("@/api/authorize", () => ({ authorize: vi.fn(), requireOperator: vi.fn() }));
vi.mock("@/server/adapters/db.client", () => ({
    default: { client: { appCronJob: { findFirst: mocks.findJob } } },
}));
vi.mock("@/server/jobs/app-job.service", () => ({
    default: {
        getView: mocks.view,
        save: mocks.save,
        setEnabled: mocks.setEnabled,
        delete: mocks.remove,
        runNowByName: mocks.runNow,
        runCommand: mocks.runCommand,
    },
}));
vi.mock("@/server/jobs/app-job-run.service", () => ({ default: { cancel: mocks.cancel } }));
vi.mock("@/server/jobs/run-output.service", () => ({ default: { read: mocks.output } }));

import { appJobsRoutes } from "./app-jobs.routes";
import { appRoutesUnderTest } from "./app-routes-test.utils";

const call = appRoutesUnderTest(appJobsRoutes);
const job = { name: "cleanup", schedule: "0 3 * * *", command: "node cleanup.js", enabled: true, timeoutMinutes: 30 };

beforeEach(() => {
    vi.clearAllMocks();
    mocks.resolve.mockResolvedValue({ rows: { app: { id: "web" } }, subject: {} });
    mocks.findJob.mockResolvedValue({ id: "job-1" });
});

describe("an App's jobs", () => {
    it("lists the jobs and runs, and saves a job", async () => {
        mocks.view.mockResolvedValue({ cronJobs: [], runs: [] });
        expect(await call("GET", "/apps/web/cron-jobs")).toEqual({
            status: 200,
            body: { cronJobs: [], runs: [] },
        });

        expect((await call("POST", "/apps/web/cron-jobs", job)).body).toEqual({ message: "Cron job saved" });
        expect(mocks.save).toHaveBeenCalledWith("web", job);
        expect((await call("POST", "/apps/web/cron-jobs", { ...job, schedule: "" })).status).toBe(422);
    });

    it("suspends, deletes and runs a job by its name, and refuses one the App does not have", async () => {
        const suspended = await call("POST", "/apps/web/cron-jobs/cleanup/enabled", { enabled: false });
        expect(suspended.body).toEqual({ message: "Cron job suspended" });
        expect(mocks.setEnabled).toHaveBeenCalledWith("web", "job-1", false);

        expect((await call("DELETE", "/apps/web/cron-jobs/cleanup")).status).toBe(200);
        expect(mocks.remove).toHaveBeenCalledWith("web", "job-1");

        mocks.findJob.mockResolvedValueOnce(null);
        expect((await call("DELETE", "/apps/web/cron-jobs/other")).status).toBe(404);

        mocks.runNow.mockResolvedValue("run-1");
        expect((await call("POST", "/apps/web/cron-jobs/cleanup/run", {})).body).toEqual({ runId: "run-1" });
        expect(mocks.runNow).toHaveBeenCalledWith("web", "cleanup");
    });

    it("cancels a run by its ID", async () => {
        const runId = "6f1c2b9e-4d3a-4f5b-8c7d-1e2f3a4b5c6d";
        expect((await call("POST", `/apps/web/runs/${runId}/cancel`, {})).status).toBe(200);
        expect(mocks.cancel).toHaveBeenCalledWith(runId);
        expect((await call("POST", "/apps/web/runs/nightly/cancel", {})).status).toBe(422);
    });

    it("runs a command and reads a run's output, from a time on", async () => {
        mocks.runCommand.mockResolvedValue("run-2");
        const started = await call("POST", "/apps/web/commands", { command: "npm run seed", timeoutMinutes: 5 });
        expect(started.body).toEqual({ runId: "run-2" });
        expect(mocks.runCommand).toHaveBeenCalledWith("web", "npm run seed", 5);

        const path = "/apps/web/runs/6f1c2b9e-4d3a-4f5b-8c7d-1e2f3a4b5c6d/output";
        const output = { output: "done\n", state: "LIVE", serverOffline: false };
        mocks.output.mockResolvedValueOnce(output).mockResolvedValueOnce(undefined);
        expect((await call("GET", `${path}?since=2026-10-20T03:00:05Z`)).body).toEqual(output);
        expect(mocks.output).toHaveBeenCalledWith(
            "web",
            "6f1c2b9e-4d3a-4f5b-8c7d-1e2f3a4b5c6d",
            "2026-10-20T03:00:05Z",
        );
        expect((await call("GET", path)).status).toBe(404);
        expect((await call("GET", `${path}?since=yesterday`)).status).toBe(422);
    });
});

const mocks = vi.hoisted(() => ({
    db: {
        appCronJob: { findMany: vi.fn() },
        workloadOwnership: { findMany: vi.fn() },
        appJobRun: {
            findMany: vi.fn(),
            findFirst: vi.fn(),
            findUnique: vi.fn(),
            updateMany: vi.fn(),
            deleteMany: vi.fn(),
        },
    },
    tasks: { prune: vi.fn(), output: vi.fn(), find: vi.fn(), cancel: vi.fn() },
    signal: vi.fn(),
    reconcile: vi.fn(),
    publish: vi.fn(),
}));

vi.mock("@/server/adapters/db.client", () => ({ default: { client: mocks.db } }));
vi.mock("@/server/runtime/task.service", () => ({ default: mocks.tasks }));
vi.mock("@/server/compute/node-work-signal.utils", () => ({ signalNodeWork: mocks.signal }));
vi.mock("@/server/alerts/alert.service", () => ({ default: { reconcile: mocks.reconcile } }));
vi.mock("@/server/utils/live-changes.utils", () => ({ liveChanges: { publish: mocks.publish } }));

import type { Task } from "@prisma/client";
import appJobRunService from "./app-job-run.service";

const now = new Date("2026-10-28T12:00:00Z");
const failedAt = new Date("2026-10-28T03:01:00Z");
const runId = "6f1c2b9e-4d3a-4f5b-8c7d-1e2f3a4b5c6d";

const task = (patch: Partial<Task> = {}) =>
    ({
        id: "t0123456789ab",
        source: `run-${runId}`,
        state: "SUCCEEDED",
        exitCode: 0,
        oomKilled: false,
        timedOut: false,
        cancelled: false,
        error: null,
        timeoutSeconds: 3600,
        finishedAt: failedAt,
        ...patch,
    }) as Task;

beforeEach(() => {
    vi.resetAllMocks();
    mocks.db.appCronJob.findMany.mockResolvedValue([]);
    mocks.db.appJobRun.findMany.mockResolvedValue([]);
    mocks.db.workloadOwnership.findMany.mockResolvedValue([]);
    mocks.db.appJobRun.updateMany.mockResolvedValue({ count: 1 });
    mocks.db.appJobRun.findUnique.mockResolvedValue({ id: runId, appId: "web" });
    mocks.tasks.output.mockResolvedValue({ output: "done\n", outputTruncated: false });
});

describe("appJobRunService.recordEnd", () => {
    it("ends the run as its task ended, with its output, and tells open pages", async () => {
        await appJobRunService.recordEnd(task(), "tail");

        expect(mocks.tasks.output).toHaveBeenCalledWith(task(), "tail");
        expect(mocks.db.appJobRun.updateMany).toHaveBeenCalledWith({
            where: { id: runId },
            data: {
                taskId: "t0123456789ab",
                status: "SUCCEEDED",
                exitCode: 0,
                failureReason: null,
                failure: null,
                finishedAt: failedAt,
                output: "done\n",
                outputTruncated: false,
            },
        });
        expect(mocks.publish).toHaveBeenCalledWith({ topic: "run", id: runId, appId: "web" });
    });

    it("says why a failed run failed", async () => {
        await appJobRunService.recordEnd(task({ state: "FAILED", exitCode: 2 }), null);
        expect(mocks.db.appJobRun.updateMany.mock.calls[0][0].data).toMatchObject({
            status: "FAILED",
            exitCode: 2,
            failureReason: "EXIT_CODE",
            failure: "the command exited with code 2.",
        });
    });

    it("ends a run cancelled before its container started without asking its Server for output", async () => {
        await appJobRunService.recordEnd(task({ state: "FAILED", exitCode: null, cancelled: true }), null);
        expect(mocks.tasks.output).not.toHaveBeenCalled();
        expect(mocks.db.appJobRun.updateMany.mock.calls[0][0].data).toMatchObject({
            status: "CANCELLED",
            failureReason: null,
            failure: null,
            output: "",
        });
    });

    it("changes nothing for a task that is not a run's, and tells no one of a run that is gone", async () => {
        await appJobRunService.recordEnd(task({ source: "pre-deploy-d1" }), null);
        expect(mocks.db.appJobRun.updateMany).not.toHaveBeenCalled();

        mocks.db.appJobRun.updateMany.mockResolvedValue({ count: 0 });
        await appJobRunService.recordEnd(task(), null);
        expect(mocks.publish).not.toHaveBeenCalled();
    });
});

describe("appJobRunService.cancel", () => {
    const stored = (patch = {}) =>
        mocks.db.appJobRun.findUnique.mockResolvedValue({ appId: "web", status: "RUNNING", serverId: null, ...patch });

    it("cancels a run's task, and wakes the Server of one its schedule started", async () => {
        stored();
        mocks.tasks.find.mockResolvedValue({ id: "t1" });
        await appJobRunService.cancel(runId);
        expect(mocks.db.appJobRun.updateMany).toHaveBeenCalledWith({
            where: { id: runId, status: "RUNNING", cancelRequestedAt: null },
            data: { cancelRequestedAt: expect.any(Date) },
        });
        expect(mocks.tasks.find).toHaveBeenCalledWith(`run-${runId}`);
        expect(mocks.tasks.cancel).toHaveBeenCalledWith("t1");
        expect(mocks.signal).not.toHaveBeenCalled();
        expect(mocks.publish).toHaveBeenCalledWith({ topic: "run", id: runId, appId: "web" });

        stored({ serverId: "s1" });
        mocks.tasks.find.mockResolvedValue(null);
        await appJobRunService.cancel(runId);
        expect(mocks.tasks.cancel).toHaveBeenCalledTimes(1);
        expect(mocks.signal).toHaveBeenCalledWith("s1");
    });

    it("leaves a run that ended or is gone alone", async () => {
        stored({ status: "SUCCEEDED" });
        await appJobRunService.cancel(runId);
        mocks.db.appJobRun.findUnique.mockResolvedValue(null);
        await appJobRunService.cancel(runId);
        expect(mocks.tasks.find).not.toHaveBeenCalled();
        expect(mocks.publish).not.toHaveBeenCalled();
    });
});

describe("appJobRunService.sweep", () => {
    const app = {
        name: "web",
        projectId: "p-1",
        environmentId: "env-1",
        desiredState: "RUNNING",
        project: { name: "Shop", organizationId: "org-1" },
        environment: { name: "Production", computeId: "c1" },
        _count: { rollouts: 1 },
    };
    const createdAt = new Date("2026-10-01T00:00:00Z");
    const alert = {
        organizationId: "org-1",
        kind: "CRON_JOB_FAILED",
        path: "/p-1/env-1/web/settings#cron-jobs",
        appId: "web",
        computeId: "c1",
    };

    it("drops runs and tasks past seven days, and opens an Alert for a Cron job whose latest run failed", async () => {
        mocks.db.appCronJob.findMany.mockResolvedValue([
            {
                id: "job-1",
                name: "nightly-report",
                appId: "web",
                createdAt,
                app,
                runs: [{ id: runId, status: "FAILED", failure: "it ran out of memory.", finishedAt: failedAt }],
            },
            { id: "job-2", name: "hourly", appId: "web", createdAt, app, runs: [{ id: "r2", status: "SUCCEEDED" }] },
            { id: "job-3", name: "new", appId: "web", createdAt, app, runs: [] },
        ]);
        mocks.db.workloadOwnership.findMany.mockResolvedValue(
            ["job-1", "job-2", "job-3"].map((id) => ({ workload: `cron:${id}` })),
        );

        await appJobRunService.sweep(now);

        const weekAgo = new Date("2026-10-21T12:00:00Z");
        expect(mocks.db.appJobRun.deleteMany).toHaveBeenCalledWith({ where: { startedAt: { lt: weekAgo } } });
        expect(mocks.tasks.prune).toHaveBeenCalledWith(weekAgo);
        expect(mocks.reconcile).toHaveBeenCalledWith("CRON_JOB_FAILED", [
            {
                ...alert,
                subjectId: "job-1",
                subjectName: "nightly-report of web (Shop · Production)",
                detail: `The latest run of nightly-report ended at 28 Oct 2026, 03:01 UTC and failed because it ran out of memory. Its output is under Cron jobs in the App's Settings, and in fastploy logs web --run ${runId}.`,
            },
        ]);
    });

    it("opens an Alert for a running App's job no Server took for two minutes, never for a stopped App's", async () => {
        mocks.db.appCronJob.findMany.mockResolvedValue([
            { id: "job-1", name: "nightly", appId: "web", createdAt, app, runs: [] },
            { id: "job-2", name: "fresh", appId: "web", createdAt: new Date("2026-10-28T11:59:00Z"), app, runs: [] },
            {
                id: "job-3",
                name: "paused",
                appId: "web",
                createdAt,
                app: { ...app, desiredState: "STOPPED" },
                runs: [],
            },
            {
                id: "job-4",
                name: "undeployed",
                appId: "web",
                createdAt,
                app: { ...app, _count: { rollouts: 0 } },
                runs: [],
            },
        ]);

        await appJobRunService.sweep(now);

        expect(mocks.reconcile).toHaveBeenCalledWith("CRON_JOB_FAILED", [
            expect.objectContaining({ ...alert, subjectId: "job-1", detail: expect.stringContaining("No Server") }),
        ]);
    });

    it("ends a scheduled run nothing will report the end of as lost", async () => {
        // The first read is of followed runs whose client is gone.
        mocks.db.appJobRun.findMany.mockResolvedValueOnce([]).mockResolvedValueOnce([{ id: runId, appId: "web" }]);

        await appJobRunService.sweep(now);

        expect(mocks.db.appJobRun.findMany).toHaveBeenCalledWith(
            expect.objectContaining({
                where: expect.objectContaining({ trigger: "SCHEDULE", status: "RUNNING", taskId: null }),
            }),
        );
        expect(mocks.db.appJobRun.updateMany).toHaveBeenCalledWith({
            where: { id: runId, status: "RUNNING" },
            data: expect.objectContaining({
                status: "FAILED",
                failureReason: "UNKNOWN",
                failure:
                    "its Server restarted or lost it before Fastploy saw how it ended. It may have done part of its work, so Fastploy does not run it again by itself.",
                finishedAt: now,
            }),
        });
        expect(mocks.publish).toHaveBeenCalledWith({ topic: "run", id: runId, appId: "web" });
    });
});

describe("appJobRunService.sweep of a run being cancelled", () => {
    it("ends one whose Server is gone as cancelled, not as lost", async () => {
        mocks.db.appJobRun.findMany
            .mockResolvedValueOnce([])
            .mockResolvedValueOnce([{ id: runId, appId: "web", cancelRequestedAt: failedAt }]);
        await appJobRunService.sweep(now);
        expect(mocks.db.appJobRun.updateMany).toHaveBeenCalledWith({
            where: { id: runId, status: "RUNNING" },
            data: { status: "CANCELLED", address: null, finishedAt: now },
        });
    });
});

describe("appJobRunService reads", () => {
    it("lists an App's runs newest first and finds one by ID with its output and task", async () => {
        const row = {
            id: runId,
            cronJobId: null,
            cronJobName: "nightly-report",
            trigger: "PERSON",
            command: "node report.js",
            status: "FAILED",
            exitCode: 1,
            failureReason: "EXIT_CODE",
            failure: "the command exited with code 1.",
            dueAt: null,
            startedAt: failedAt,
            finishedAt: null,
            output: null,
            outputTruncated: false,
            task: null,
        };
        mocks.db.appJobRun.findMany.mockResolvedValue([row]);
        const since = new Date("2026-10-27T00:00:00Z");
        await expect(appJobRunService.list("web", { since, limit: 5 })).resolves.toEqual([
            expect.objectContaining({ id: runId, job: "nightly-report", cronJobId: undefined }),
        ]);
        expect(mocks.db.appJobRun.findMany).toHaveBeenCalledWith({
            where: { appId: "web", cronJobId: undefined, startedAt: { gte: since } },
            orderBy: { startedAt: "desc" },
            take: 5,
        });
        mocks.db.appJobRun.findFirst.mockResolvedValue(row);
        await expect(appJobRunService.find("web", runId)).resolves.toMatchObject({ output: "", task: null });
        mocks.db.appJobRun.findFirst.mockResolvedValue(null);
        await expect(appJobRunService.find("web", "gone")).resolves.toBeUndefined();
    });

    it("names a run's task by the run", () => {
        expect(appJobRunService.taskSource(runId)).toBe(`run-${runId}`);
    });
});

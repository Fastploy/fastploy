const leaseEnd = vi.hoisted(() => new Date("2026-10-28T12:05:00Z"));
const mocks = vi.hoisted(() => {
    const db = {
        app: { findUniqueOrThrow: vi.fn() },
        stackMember: { findFirst: vi.fn() },
        rollout: { findFirst: vi.fn() },
        appJobRun: {
            create: vi.fn(),
            updateMany: vi.fn(),
            deleteMany: vi.fn(),
            count: vi.fn(),
            findMany: vi.fn(),
        },
        appCronJob: {
            findMany: vi.fn(),
            findFirst: vi.fn(),
            findUnique: vi.fn(),
            create: vi.fn(),
            update: vi.fn(),
            delete: vi.fn(),
        },
    };
    return {
        db,
        transaction: vi.fn(async (write: (tx: typeof db) => Promise<unknown>) => write(db)),
        withMutableApp: vi.fn(async (_appId: string, operation: () => Promise<unknown>) => operation()),
        assertNotHeld: vi.fn(),
        storedRuns: vi.fn(),
        storedRun: vi.fn(),
        cancelRun: vi.fn(),
        startTask: vi.fn(),
        cancelTask: vi.fn(),
        logText: vi.fn(),
        publish: vi.fn(),
        reconcileForApp: vi.fn(),
        ownerOf: vi.fn(),
        release: vi.fn(),
        publishWorkloads: vi.fn(),
    };
});

vi.mock("@/server/adapters/db.client", () => ({
    default: { client: { ...mocks.db, $transaction: mocks.transaction } },
}));
vi.mock("./app-job-run.service", () => ({
    followedUntil: () => leaseEnd,
    default: {
        list: mocks.storedRuns,
        latest: mocks.storedRuns,
        find: mocks.storedRun,
        cancel: mocks.cancelRun,
        taskSource: (id: string) => `run-${id}`,
    },
}));
vi.mock("@/server/deployments/app-deployment.service", () => ({
    default: { withMutableApp: mocks.withMutableApp, assertNotHeld: mocks.assertNotHeld },
}));
vi.mock("@/server/runtime/task.service", () => ({ default: { start: mocks.startTask, cancel: mocks.cancelTask } }));
vi.mock("@/server/runtime/runtime-client", () => ({ default: { logText: mocks.logText } }));
vi.mock("@/server/utils/live-changes.utils", () => ({ liveChanges: { publish: mocks.publish } }));
vi.mock("@/server/runtime/cron-job-placement.service", () => ({
    default: { reconcileForApp: mocks.reconcileForApp, ownerOf: mocks.ownerOf, release: mocks.release },
}));
vi.mock("@/server/runtime/workload-desired.service", () => ({ default: { publish: mocks.publishWorkloads } }));

import { Prisma } from "@prisma/client";
import appJobService from "./app-job.service";

const now = new Date("2026-10-28T12:00:00Z");
const job = { id: "job-1", appId: "web", name: "nightly", schedule: "0 3 * * *", enabled: true, command: "node r.js" };

beforeEach(() => {
    vi.resetAllMocks();
    mocks.transaction.mockImplementation(async (write) => write(mocks.db));
    mocks.withMutableApp.mockImplementation(async (_appId, operation) => operation());
    mocks.db.app.findUniqueOrThrow.mockResolvedValue({
        environmentId: "env-1",
        appType: "APP",
        previewSourceAppId: null,
    });
    mocks.db.rollout.findFirst.mockResolvedValue({ deploymentId: "deploy-1" });
    mocks.startTask.mockResolvedValue({ id: "t0123456789ab" });
    mocks.storedRuns.mockResolvedValue([]);
    mocks.ownerOf.mockResolvedValue({ serverId: "s1", movingTo: null });
    mocks.release.mockResolvedValue(["s1"]);
});

describe("Cron jobs", () => {
    it("shows each job with its next run while it is on, and the runs Fastploy recorded", async () => {
        mocks.db.appCronJob.findMany.mockResolvedValue([job, { ...job, id: "job-2", enabled: false }]);
        mocks.storedRuns.mockResolvedValue([{ id: "r1" }]);

        const view = await appJobService.getView("web", now);

        expect(view.cronJobs.map(({ nextRunAt }) => nextRunAt)).toEqual([new Date("2026-10-29T03:00:00Z"), undefined]);
        expect(view.runs).toEqual([{ id: "r1" }]);
    });

    it("lists the latest run of each job, and refuses a job the App does not have", async () => {
        mocks.db.appCronJob.findMany.mockResolvedValue([job]);
        mocks.storedRuns.mockResolvedValue([{ id: "r1", cronJobId: "job-1" }]);
        const [listed] = await appJobService.listCronJobs("web", now);
        expect(listed?.lastRun).toEqual({ id: "r1", cronJobId: "job-1" });

        mocks.db.appCronJob.findUnique.mockResolvedValue(null);
        await expect(appJobService.listRunsOf("web", { job: "gone", limit: 5 })).rejects.toThrow(
            "This App has no cron job gone.",
        );
    });

    it("saves, suspends and deletes a job under the App's lock, and says what a refusal means", async () => {
        const { id: _, appId: __, ...edit } = job;
        await appJobService.save("web", { ...edit, timeoutMinutes: 60 });
        expect(mocks.db.appCronJob.create).toHaveBeenCalledWith({
            data: { ...edit, timeoutMinutes: 60, appId: "web" },
        });
        await appJobService.setEnabled("web", "job-1", false);
        expect(mocks.db.appCronJob.update).toHaveBeenCalledWith({
            where: { id: "job-1", appId: "web" },
            data: { enabled: false },
        });
        mocks.db.appJobRun.findMany.mockResolvedValue([{ id: "r1" }, { id: "r2" }]);
        await appJobService.delete("web", "job-1");
        expect(mocks.db.appCronJob.delete).toHaveBeenCalledWith({ where: { id: "job-1", appId: "web" } });
        expect(mocks.cancelRun.mock.calls).toEqual([["r1"], ["r2"]]);
        expect(mocks.withMutableApp).toHaveBeenCalledTimes(3);
        expect(mocks.reconcileForApp).toHaveBeenCalledTimes(2);
        expect(mocks.publishWorkloads).toHaveBeenCalledWith(["s1"]);

        mocks.db.appCronJob.create.mockRejectedValue(
            new Prisma.PrismaClientKnownRequestError("unique", { code: "P2002", clientVersion: "7" }),
        );
        await expect(appJobService.save("web", { ...edit, timeoutMinutes: 60 })).rejects.toThrow(
            "This App already has a cron job with this name.",
        );
    });

    it("keeps Cron jobs off databases and previews", async () => {
        mocks.db.app.findUniqueOrThrow.mockResolvedValue({ appType: "POSTGRES", previewSourceAppId: null });
        await expect(appJobService.setEnabled("web", "job-1", true)).rejects.toThrow("Databases do not run jobs.");
        mocks.db.app.findUniqueOrThrow.mockResolvedValue({ appType: "APP", previewSourceAppId: "web" });
        await expect(appJobService.setEnabled("web", "job-1", true)).rejects.toThrow("Previews do not run cron jobs.");
    });
});

describe("runs", () => {
    it("runs a command as a task of the Deployment the App serves, recorded first and named by the run", async () => {
        const runId = await appJobService.runCommand("web", "yarn db:migrate", 15);

        expect(mocks.db.appJobRun.create).toHaveBeenCalledWith({
            data: expect.objectContaining({
                id: runId,
                appId: "web",
                trigger: "PERSON",
                command: "yarn db:migrate",
                status: "RUNNING",
                cronJobId: null,
            }),
        });
        expect(mocks.startTask).toHaveBeenCalledWith({
            appId: "web",
            deploymentId: "deploy-1",
            source: `run-${runId}`,
            command: "yarn db:migrate",
            timeoutSeconds: 900,
        });
        expect(mocks.db.appJobRun.updateMany).toHaveBeenCalledWith({
            where: { id: runId },
            data: { taskId: "t0123456789ab" },
        });
        expect(mocks.publish).toHaveBeenCalledWith({ topic: "run", id: runId, appId: "web" });
    });

    it("gives only a followed run a time until which it goes on by itself", async () => {
        await appJobService.runCommand("web", "ls", 5, true);
        await appJobService.runCommand("web", "ls", 5);
        expect(mocks.db.appJobRun.create.mock.calls.map(([{ data }]) => data.followedUntil)).toEqual([leaseEnd, null]);
    });

    it("cancels the task of a run someone cancelled before it had one", async () => {
        mocks.db.appJobRun.count.mockResolvedValueOnce(0).mockResolvedValueOnce(1);
        await appJobService.runCommand("web", "ls");
        expect(mocks.cancelTask).not.toHaveBeenCalled();

        const runId = await appJobService.runCommand("web", "ls");
        expect(mocks.db.appJobRun.count).toHaveBeenLastCalledWith({
            where: { id: runId, cancelRequestedAt: { not: null } },
        });
        expect(mocks.cancelTask).toHaveBeenCalledWith("t0123456789ab");
    });

    it("keeps no run whose task cannot start, and refuses one before the first deploy", async () => {
        mocks.startTask.mockRejectedValue(new Error("No Server of this Compute can run it now."));
        await expect(appJobService.runCommand("web", "ls")).rejects.toThrow("No Server");
        expect(mocks.db.appJobRun.deleteMany).toHaveBeenCalledTimes(1);

        mocks.db.rollout.findFirst.mockResolvedValue(null);
        await expect(appJobService.runCommand("web", "ls")).rejects.toThrow(
            "Deploy this App first. Jobs run its current Deployment.",
        );
    });

    it("runs a Cron job now with its command and limit, unless a run of it still goes", async () => {
        mocks.db.appCronJob.findUnique.mockResolvedValue({ id: "job-1" });
        mocks.db.appCronJob.findFirst.mockResolvedValue({ ...job, timeoutMinutes: 5 });
        mocks.db.appJobRun.count.mockResolvedValue(0);

        await appJobService.runNowByName("web", "nightly");
        expect(mocks.db.appJobRun.create.mock.calls[0][0].data).toMatchObject({
            cronJobId: "job-1",
            cronJobName: "nightly",
        });
        expect(mocks.startTask.mock.calls[0][0]).toMatchObject({
            command: "node r.js",
            timeoutSeconds: 300,
            cronJob: { id: "job-1", serverId: "s1" },
        });

        mocks.ownerOf.mockResolvedValue({ serverId: "s1", movingTo: "s2" });
        await expect(appJobService.runNow("web", "job-1")).rejects.toThrow("moving to another Server");
        mocks.ownerOf.mockResolvedValue(null);
        await expect(appJobService.runNow("web", "job-1")).rejects.toThrow();
        expect(mocks.reconcileForApp).toHaveBeenCalledWith("web");

        mocks.db.appJobRun.count.mockResolvedValue(1);
        await expect(appJobService.runNow("web", "job-1")).rejects.toThrow("This cron job is running.");
        mocks.db.appCronJob.findUnique.mockResolvedValue(null);
        await expect(appJobService.runNowByName("web", "gone")).rejects.toThrow("This App has no cron job gone.");
    });

    it("reads a running run's output from its Server, and an ended one's from what Fastploy kept", async () => {
        const task = { id: "t1", environmentId: "env-1", serverId: "s1", startedAt: now, finishedAt: null };
        mocks.storedRun.mockResolvedValue({ output: "", task });
        mocks.logText.mockResolvedValue("2026-10-28T12:00:01Z hi\n");
        await expect(appJobService.getRunLogs("web", "r1")).resolves.toBe("2026-10-28T12:00:01Z hi\n");
        expect(mocks.logText).toHaveBeenCalledWith(
            { taskId: "t1", environmentId: "env-1", serverId: "s1" },
            { tail: 5_000 },
        );
        await appJobService.getRunLogs("web", "r1", "2026-10-28T12:00:00Z");
        expect(mocks.logText).toHaveBeenLastCalledWith(expect.anything(), { since: "2026-10-28T12:00:00Z" });

        mocks.storedRun.mockResolvedValue({
            output: "2026-10-28T11:00:00Z old\n2026-10-28T12:00:02Z new",
            task: { ...task, finishedAt: now },
        });
        await expect(appJobService.getRunLogs("web", "r1", "2026-10-28T12:00:00Z")).resolves.toBe(
            "2026-10-28T12:00:02Z new",
        );
        mocks.storedRun.mockResolvedValue(undefined);
        await expect(appJobService.getRunLogs("web", "gone")).resolves.toBeUndefined();
    });

    it("refuses a schedule that never runs without breaking other jobs", async () => {
        const { cronJobEditZodModel } = await import("@/shared/model/app-job.model");
        const bad = { ...job, schedule: "0 0 31 2 *", timeoutMinutes: 60 };
        expect.soft(cronJobEditZodModel.safeParse(bad).success).toBe(false);
        mocks.db.appCronJob.findMany.mockResolvedValue([job, bad]);
        await expect(appJobService.getView("web", now)).resolves.toMatchObject({
            cronJobs: expect.arrayContaining([expect.objectContaining({ name: job.name, schedule: job.schedule })]),
        });
    });
    it("shows the Agent's next run for stepped days with a weekday", async () => {
        mocks.db.appCronJob.findMany.mockResolvedValue([{ ...job, schedule: "0 0 */2 * 1" }]);
        const view = await appJobService.getView("web", new Date("2026-12-30T10:00:00Z"));
        expect(view.cronJobs[0]?.nextRunAt).toEqual(new Date("2027-01-11T00:00:00Z"));
    });
});

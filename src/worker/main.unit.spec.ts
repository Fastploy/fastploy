import { vi } from "vitest";

const calls = vi.hoisted(() => [] as string[]);
const recorded = vi.hoisted(() => (name: string, result?: unknown) => (..._args: unknown[]) => {
    calls.push(name);
    return result;
});
const leadership = vi.hoisted(() => ({
    created: [] as { lead: () => Promise<void>; stepDown: () => Promise<void>; options: unknown }[],
    start: vi.fn(),
    stop: vi.fn(async () => undefined),
}));

vi.mock("@/server/stacks/stack-lifecycle.service", () => ({
    default: { reconcile: recorded("stackLifecycle.reconcile", Promise.resolve()) },
}));
vi.mock("@/server/stacks/file/file-stack.service", () => ({
    default: { deployQueuedPushes: recorded("fileStack.deployQueuedPushes", Promise.resolve()) },
}));
vi.mock("./jobs/backup-scheduler.service", () => ({
    default: {
        reconcile: recorded("backupScheduler.reconcile", Promise.resolve()),
        configure: recorded("backupScheduler.configure"),
    },
}));
vi.mock("./jobs/stack-deployment-runner.service", () => ({
    default: { runQueued: recorded("stackDeploymentRunner.runQueued", Promise.resolve()) },
}));
vi.mock("./jobs/control-plane-health.service", () => ({
    default: {
        writeHeartbeat: recorded("controlPlaneHealth.writeHeartbeat", Promise.resolve()),
        configure: recorded("control-plane-health.configure"),
    },
}));
vi.mock("./jobs/schedule.service", () => ({
    default: {
        scheduleJob: recorded("schedule.scheduleJob"),
        cancelAllJobs: recorded("schedule.cancelAllJobs"),
        whenIdle: recorded("schedule.whenIdle", Promise.resolve()),
    },
}));
vi.mock("./jobs/maintenance.service", () => ({
    default: { configureMaintenanceCronJobs: recorded("maintenance.configure") },
}));
vi.mock("./jobs/app-log-archive.service", () => ({
    default: { configureCronJobs: recorded("appLogArchive.configure") },
}));
vi.mock("./signals", () => ({
    listenForSignals: recorded(
        "listenForSignals",
        Promise.resolve(async () => {
            calls.push("stopListening");
        }),
    ),
}));
vi.mock("./leader", () => ({
    WorkerLeadership: class {
        start = leadership.start;
        stop = leadership.stop;
        constructor(lead: () => Promise<void>, stepDown: () => Promise<void>, options: unknown) {
            leadership.created.push({ lead, stepDown, options });
        }
    },
}));
for (const name of [
    "alert-monitor",
    "autoscaler",
    "app-deletion-reconciler",
    "certificate-issuer",
    "build-runner",
    "deployment-image-copy",
    "metrics-collector",
    "node-cleanup-reconciler",
    "app-domain-reconciler",
    "planned-extensions",
    "pooled-databases",
    "runtime-reconciler",
    "server-health",
    "server-security-monitor",
    "system-update-runner",
    "zeeli-vault-change-watch",
]) {
    vi.doMock(`./jobs/${name}.service`, () => ({ default: { configure: recorded(`${name}.configure`) } }));
}

const { runWorker, startWorker, stopWorker } = await import("./main");
const { default: scheduleService } = await import("./jobs/schedule.service");

describe("the worker", () => {
    beforeEach(() => {
        calls.length = 0;
        vi.spyOn(console, "log").mockImplementation(() => undefined);
    });
    afterEach(() => vi.restoreAllMocks());

    it("listens first, finishes interrupted work, starts every schedule, and beats last", async () => {
        await startWorker();

        expect(calls.slice(0, 4)).toEqual([
            "listenForSignals",
            "backupScheduler.reconcile",
            "stackLifecycle.reconcile",
            "stackDeploymentRunner.runQueued",
        ]);
        expect(calls.slice(4, -1).toSorted()).toEqual(
            [
                "alert-monitor.configure",
                "app-deletion-reconciler.configure",
                "appLogArchive.configure",
                "autoscaler.configure",
                "backupScheduler.configure",
                "build-runner.configure",
                "deployment-image-copy.configure",
                "certificate-issuer.configure",
                "control-plane-health.configure",
                "maintenance.configure",
                "metrics-collector.configure",
                "node-cleanup-reconciler.configure",
                "app-domain-reconciler.configure",
                "planned-extensions.configure",
                "pooled-databases.configure",
                "runtime-reconciler.configure",
                "schedule.scheduleJob",
                "schedule.scheduleJob",
                "server-health.configure",
                "server-security-monitor.configure",
                "system-update-runner.configure",
                "zeeli-vault-change-watch.configure",
            ].toSorted(),
        );
        expect(calls.at(-1)).toBe("controlPlaneHealth.writeHeartbeat");
    });

    it("runs queued Stack operations every minute, since a signal can be lost", async () => {
        const scheduleJob = vi.spyOn(scheduleService, "scheduleJob");
        await startWorker();
        const operations = scheduleJob.mock.calls.find(([name]) => name === "stack-operations");
        expect(operations?.[1]).toBe("* * * * *");
        calls.length = 0;
        assert.isDefined(operations);
        (operations[2] as () => void)();
        expect(calls).toEqual(["stackLifecycle.reconcile"]);
    });

    it("deploys pushes that waited for their Environment every ten seconds", async () => {
        const scheduleJob = vi.spyOn(scheduleService, "scheduleJob");
        await startWorker();

        const [name, cron, callback] = scheduleJob.mock.lastCall ?? [];
        expect([name, cron]).toEqual(["queued-pushes", "*/10 * * * * *"]);
        (callback as () => void)();
        expect(calls).toContain("fileStack.deployQueuedPushes");
    });

    it("keeps the worker running when a pass over the queued pushes fails, and never overlaps two passes", async () => {
        const { default: fileStackService } = await import("@/server/stacks/file/file-stack.service");
        const { default: realSchedule } =
            await vi.importActual<typeof import("./jobs/schedule.service")>("./jobs/schedule.service");
        const error = vi.spyOn(console, "error").mockImplementation(() => undefined);
        const scheduleJob = vi.spyOn(scheduleService, "scheduleJob");
        await startWorker();
        const [name, , callback] = scheduleJob.mock.lastCall ?? [];
        assert(name === "queued-pushes" && callback !== undefined);
        realSchedule.scheduleJob(name, "0 0 1 1 *", callback);
        onTestFinished(() => realSchedule.cancelAllJobs());
        const turn = () => realSchedule.jobs.get(name)?.run(new Date());

        const failure = new Error("database down");
        const pass = Promise.withResolvers<void>();
        const deploy = vi.spyOn(fileStackService, "deployQueuedPushes").mockReturnValueOnce(pass.promise);
        const first = turn();
        await turn();
        expect(deploy).toHaveBeenCalledOnce();

        pass.reject(failure);
        await first;
        expect(error).toHaveBeenCalledWith("[ScheduleService] Job queued-pushes failed.", failure);
        await turn();
        expect(deploy).toHaveBeenCalledTimes(2);
    });

    it("does not start the schedules when recovery fails, so the leadership tries again", async () => {
        const { default: stackLifecycleService } = await import("@/server/stacks/stack-lifecycle.service");
        vi.spyOn(stackLifecycleService, "reconcile").mockRejectedValueOnce(new Error("database down"));

        await expect(startWorker()).rejects.toThrow("database down");
        expect(calls).not.toContain("schedule.scheduleJob");
        expect(calls).not.toContain("controlPlaneHealth.writeHeartbeat");
    });

    it("stops every schedule and listening", async () => {
        await startWorker();
        calls.length = 0;

        await stopWorker();

        expect(calls).toEqual(["schedule.cancelAllJobs", "stopListening", "schedule.whenIdle"]);
    });

    it("runs only while it holds the worker lock, and gives it up when stopped", async () => {
        const stop = runWorker({ exitOnLoss: false });

        expect(leadership.start).toHaveBeenCalledOnce();
        const [created] = leadership.created;
        assert.isDefined(created);
        expect(created.lead).toBe(startWorker);
        expect(created.stepDown).toBe(stopWorker);
        expect(created.options).toEqual({ exitOnLoss: false });
        await stop();
        expect(leadership.stop).toHaveBeenCalledOnce();
    });
});

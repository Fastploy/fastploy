const mocks = vi.hoisted(() => ({
    cancelJob: vi.fn(),
    findPolicies: vi.fn(),
    getJobs: vi.fn(),
    scheduleJob: vi.fn(),
    startScheduled: vi.fn(),
    startVerification: vi.fn(),
    findArtifact: vi.fn(),
    findVerification: vi.fn(),
    sweep: vi.fn(),
    clearOwnStorage: vi.fn(),
    startVolumeBackup: vi.fn(),
    reconcileOpenTasks: vi.fn(),
    holds: vi.fn(),
}));

vi.mock("@/server/adapters/db.client", () => ({
    default: {
        client: {
            backupArtifact: { findFirst: mocks.findArtifact },
            backupPolicy: { findMany: mocks.findPolicies },
            backupVerification: { findFirst: mocks.findVerification },
        },
    },
}));
vi.mock("@/server/runtime/volume-work-holds.utils", () => ({ volumeWorkHolds: mocks.holds }));
vi.mock("@/server/backups/backup-execution.service", () => ({ default: { startScheduled: mocks.startScheduled } }));
vi.mock("@/server/backups/backup-verification.service", () => ({ default: { start: mocks.startVerification } }));
vi.mock("@/server/connections/fastploy-backups.service", () => ({ default: { sweep: mocks.sweep } }));
vi.mock("@/server/backups/backup-policy-removal.service", () => ({
    default: { clearOwnStorage: mocks.clearOwnStorage },
}));
vi.mock("@/server/backups/volume-backup.service", () => ({ default: { startScheduled: mocks.startVolumeBackup } }));
vi.mock("./backup-tasks.service", () => ({ default: { reconcileOpen: mocks.reconcileOpenTasks } }));
vi.mock("./schedule.service", () => ({
    default: {
        cancelJob: mocks.cancelJob,
        getAllJobs: mocks.getJobs,
        scheduleJob: mocks.scheduleJob,
    },
}));

import { SCHEDULE_HOLDS_DATA } from "@/server/backups/backup-policy.utils";
import backupSchedulerService from "./backup-scheduler.service";

describe("BackupSchedulerService", () => {
    beforeEach(() => {
        vi.clearAllMocks();
        mocks.holds.mockResolvedValue(new Map());
        mocks.startScheduled.mockResolvedValue(undefined);
        mocks.startVerification.mockResolvedValue(undefined);
        mocks.findArtifact.mockResolvedValue({ id: "artifact-1" });
        mocks.findVerification.mockResolvedValue(null);
        mocks.getJobs.mockReturnValue(["backup-policy-stale", "backup-verification-stale", "unrelated-job"]);
        mocks.findPolicies.mockResolvedValue([
            {
                id: "policy-1",
                organizationId: "organization-1",
                schedule: "0 2 * * *",
                createdAt: new Date("2026-07-01T00:00:00Z"),
                verificationMode: "AFTER_BACKUP",
                verificationSchedule: null,
                runs: [{ scheduleSlot: new Date("2026-07-15T02:00:00Z") }],
            },
        ]);
    });

    it("catches up one missed slot after a control-plane restart", async () => {
        vi.useFakeTimers();
        vi.setSystemTime(new Date("2026-07-16T03:00:00Z"));
        mocks.findPolicies.mockResolvedValueOnce([
            {
                id: "policy-1",
                organizationId: "organization-1",
                schedule: "0 2 * * *",
                createdAt: new Date("2026-07-01T00:00:00Z"),
                runs: [{ scheduleSlot: new Date("2026-07-15T02:00:00Z") }],
            },
        ]);

        await backupSchedulerService.reconcile();

        expect(mocks.startScheduled).toHaveBeenCalledWith(
            "organization-1",
            "policy-1",
            new Date("2026-07-16T02:00:00Z"),
        );
        vi.useRealTimers();
    });

    it.each(["UPGRADING", "MOVING", "RESTORING"])(
        "keeps a Backup due while its database is %s, and starts it when released",
        async (hold) => {
            vi.useFakeTimers();
            vi.setSystemTime(new Date("2026-07-16T03:00:00Z"));
            const [policy] = await mocks.findPolicies();
            const slot = new Date("2026-07-16T02:00:00Z");
            mocks.findPolicies.mockResolvedValue([{ ...policy, id: "upgrading", appId: "database-1" }]);
            mocks.holds.mockResolvedValue(new Map([["database-1", hold]]));
            await backupSchedulerService.reconcile();
            await backupSchedulerService.reconcile();
            expect(mocks.startScheduled).not.toHaveBeenCalled();

            mocks.holds.mockResolvedValue(new Map());
            mocks.getJobs.mockReturnValue(["fastploy-backups-sweep"]);
            await backupSchedulerService.reconcile();
            mocks.findPolicies.mockResolvedValue([
                { ...policy, id: "upgrading", appId: "database-1", runs: [{ scheduleSlot: slot }] },
            ]);
            await backupSchedulerService.reconcile();
            expect(mocks.startScheduled.mock.calls).toEqual([["organization-1", "upgrading", slot]]);
            vi.useRealTimers();
        },
    );

    it("keeps the independent Test restore and Volume Backup when a database is stopped", async () => {
        vi.useFakeTimers({ now: new Date("2026-07-16T06:00:00Z") });
        onTestFinished(() => {
            vi.useRealTimers();
        });
        const [base] = await mocks.findPolicies();
        const app = { desiredState: "STOPPED" };
        mocks.findPolicies.mockResolvedValue([
            {
                ...base,
                app,
                appId: "db",
                kind: "POSTGRES_PHYSICAL",
                verificationMode: "SCHEDULED",
                verificationSchedule: "0 5 * * *",
            },
            { ...base, app, appId: "db", id: "files", kind: "VOLUME" },
        ]);
        await backupSchedulerService.reconcile();
        expect(mocks.startScheduled).not.toHaveBeenCalled();
        expect(mocks.startVolumeBackup).toHaveBeenCalledOnce();
        expect(mocks.startVerification).toHaveBeenCalledOnce();
    });

    it("schedules and catches up a Volume schedule's Backups as Volume Backups", async () => {
        vi.useFakeTimers();
        vi.setSystemTime(new Date("2026-07-16T04:00:00Z"));
        mocks.startVolumeBackup.mockResolvedValue(undefined);
        mocks.findPolicies.mockResolvedValueOnce([
            {
                id: "volume-policy",
                organizationId: "organization-1",
                kind: "VOLUME",
                schedule: "30 3 * * *",
                createdAt: new Date("2026-07-01T00:00:00Z"),
                runs: [],
            },
        ]);

        await backupSchedulerService.reconcile();

        // A schedule whose App never ran, or whose Volume was never made, holds nothing to back up yet.
        expect(mocks.findPolicies).toHaveBeenCalledWith(
            expect.objectContaining({
                where: {
                    enabled: true,
                    deletedAt: null,
                    kind: { in: ["DATABASE_LOGICAL", "POSTGRES_PHYSICAL", "VOLUME"] },
                    ...SCHEDULE_HOLDS_DATA,
                },
            }),
        );
        expect(mocks.startVolumeBackup).toHaveBeenCalledWith(
            "organization-1",
            "volume-policy",
            new Date("2026-07-16T03:30:00Z"),
        );
        expect(mocks.startScheduled).not.toHaveBeenCalled();
        const job = mocks.scheduleJob.mock.calls.find(([name]) => name === "backup-policy-volume-policy");
        assert.isDefined(job);
        await (job[2] as (date: Date) => Promise<void>)(new Date("2026-07-17T03:30:00Z"));
        expect(mocks.startVolumeBackup).toHaveBeenLastCalledWith(
            "organization-1",
            "volume-policy",
            new Date("2026-07-17T03:30:00Z"),
        );
        vi.useRealTimers();
    });

    it("replaces jobs one call at a time, so a second call cannot orphan the first one's jobs", async () => {
        let release: (policies: unknown[]) => void = () => {};
        mocks.findPolicies.mockReturnValueOnce(new Promise((resolve) => (release = resolve)));
        const first = backupSchedulerService.reconcile();
        const second = backupSchedulerService.reconcile();
        await vi.waitFor(() => expect(mocks.findPolicies).toHaveBeenCalledTimes(1));
        expect(mocks.cancelJob).not.toHaveBeenCalled();

        release([
            {
                id: "policy-2",
                organizationId: "organization-1",
                schedule: "0 3 * * *",
                createdAt: new Date(),
                runs: [],
            },
        ]);
        await Promise.all([first, second]);
        expect(mocks.findPolicies).toHaveBeenCalledTimes(2);
        // The second call found other policies, so it replaced the first one's jobs, after them.
        expect(mocks.cancelJob).toHaveBeenCalledTimes(6);
    });

    it("rechecks the policies every minute, and leaves the jobs as they are while nothing changed", async () => {
        vi.useFakeTimers({ now: new Date("2026-07-15T03:00:00Z") });
        onTestFinished(() => {
            vi.useRealTimers();
        });
        backupSchedulerService.configure();
        const schedules = mocks.scheduleJob.mock.calls.find(([name]) => name === "backup-schedules");
        expect(schedules?.slice(1)).toEqual(["* * * * *", expect.any(Function), 300_000]);

        await backupSchedulerService.reconcile();
        mocks.getJobs.mockReturnValue(["fastploy-backups-sweep", "backup-policy-policy-1"]);
        mocks.cancelJob.mockClear();
        mocks.scheduleJob.mockClear();
        mocks.startScheduled.mockClear();

        assert.isDefined(schedules);
        await (schedules[2] as () => Promise<void>)();

        expect(mocks.findPolicies).toHaveBeenCalledTimes(2);
        expect(mocks.cancelJob).not.toHaveBeenCalled();
        expect(mocks.scheduleJob).not.toHaveBeenCalled();
        expect(mocks.startScheduled).not.toHaveBeenCalled();
    });

    it("replaces only Fastploy database policy jobs", async () => {
        await backupSchedulerService.reconcile();

        expect(mocks.cancelJob).toHaveBeenCalledWith("backup-policy-stale");
        expect(mocks.cancelJob).toHaveBeenCalledWith("backup-verification-stale");
        expect(mocks.cancelJob).not.toHaveBeenCalledWith("unrelated-job");
        expect(mocks.scheduleJob).toHaveBeenCalledWith("backup-policy-policy-1", "0 2 * * *", expect.any(Function));
    });

    it("schedules and catches up disposable Restore verification", async () => {
        vi.useFakeTimers();
        vi.setSystemTime(new Date("2026-07-16T06:00:00Z"));
        mocks.findPolicies.mockResolvedValueOnce([
            {
                id: "policy-1",
                organizationId: "organization-1",
                schedule: "0 2 * * *",
                createdAt: new Date("2026-07-01T00:00:00Z"),
                verificationMode: "SCHEDULED",
                verificationSchedule: "0 5 * * *",
                runs: [{ scheduleSlot: new Date("2026-07-16T02:00:00Z") }],
            },
        ]);

        await backupSchedulerService.reconcile();

        expect(mocks.scheduleJob).toHaveBeenCalledWith(
            "backup-verification-policy-1",
            "0 5 * * *",
            expect.any(Function),
        );
        expect(mocks.startVerification).toHaveBeenCalledWith("organization-1", "artifact-1", {
            trigger: "SCHEDULED",
            scheduleSlot: new Date("2026-07-16T05:00:00Z"),
        });
        vi.useRealTimers();
    });

    it("tests a Volume schedule's latest Backup on its weekly Test restore schedule, catching up a missed one", async () => {
        vi.useFakeTimers();
        vi.setSystemTime(new Date("2026-12-13T06:00:00Z"));
        mocks.startVolumeBackup.mockResolvedValue(undefined);
        mocks.findArtifact.mockResolvedValue({ id: "volume-artifact" });
        mocks.findPolicies.mockResolvedValueOnce([
            {
                id: "volume-policy",
                organizationId: "organization-1",
                kind: "VOLUME",
                schedule: "30 3 * * *",
                createdAt: new Date("2026-12-01T00:00:00Z"),
                verificationMode: "SCHEDULED",
                verificationSchedule: "30 4 * * 0",
                runs: [{ scheduleSlot: new Date("2026-12-13T03:30:00Z") }],
            },
        ]);

        await backupSchedulerService.reconcile();

        expect(mocks.scheduleJob).toHaveBeenCalledWith(
            "backup-verification-volume-policy",
            "30 4 * * 0",
            expect.any(Function),
        );
        // The latest completed Backup of the schedule, as for a database.
        expect(mocks.findArtifact).toHaveBeenCalledWith(
            expect.objectContaining({
                where: expect.objectContaining({
                    run: { organizationId: "organization-1", policyId: "volume-policy", status: "COMPLETED" },
                }),
                orderBy: { completedAt: "desc" },
            }),
        );
        expect(mocks.startVerification).toHaveBeenCalledExactlyOnceWith("organization-1", "volume-artifact", {
            trigger: "SCHEDULED",
            scheduleSlot: new Date("2026-12-13T04:30:00Z"),
        });
        expect(mocks.startVolumeBackup).not.toHaveBeenCalled();
        vi.useRealTimers();
    });

    it("passes the exact fire time as the idempotency slot", async () => {
        await backupSchedulerService.reconcile();
        const callback = mocks.scheduleJob.mock.calls.find(([name]) => name === "backup-policy-policy-1")?.[2];
        const fireDate = new Date("2026-07-16T02:00:00Z");

        await callback(fireDate);

        expect(mocks.startScheduled).toHaveBeenCalledWith("organization-1", "policy-1", fireDate);
    });

    it("sweeps Fastploy Backups and clears deleted schedules' own storage once a day; a failure only logs", async () => {
        await backupSchedulerService.reconcile();
        expect(mocks.cancelJob).toHaveBeenCalledWith("fastploy-backups-sweep");
        const sweep = mocks.scheduleJob.mock.calls.find(([name]) => name === "fastploy-backups-sweep");
        expect(sweep?.[1]).toBe("30 5 * * *");
        const log = vi.spyOn(console, "log").mockImplementation(() => undefined);
        const error = vi.spyOn(console, "error").mockImplementation(() => undefined);
        onTestFinished(() => {
            log.mockRestore();
            error.mockRestore();
        });
        mocks.sweep.mockResolvedValueOnce(3);
        mocks.clearOwnStorage.mockResolvedValueOnce(1);
        await backupSchedulerService.sweepFastployBackups();
        expect(log).toHaveBeenCalledWith("[BackupScheduler] Fastploy Backups deleted 3 unneeded objects.");
        expect(mocks.clearOwnStorage).toHaveBeenCalledOnce();
        mocks.sweep.mockRejectedValueOnce(new Error("R2 unreachable"));
        mocks.clearOwnStorage.mockRejectedValueOnce(new Error("bucket gone"));
        await backupSchedulerService.sweepFastployBackups();
        expect(error).toHaveBeenCalledWith("[BackupScheduler] Fastploy Backups sweep failed.", expect.any(Error));
        expect(error).toHaveBeenCalledWith(
            "[BackupScheduler] Own storage of deleted schedules was not cleared.",
            expect.any(Error),
        );
    });
});

describe("the minute Backup reconcile tick", () => {
    beforeEach(() => {
        vi.clearAllMocks();
        vi.spyOn(console, "error").mockImplementation(() => undefined);
        mocks.reconcileOpenTasks.mockResolvedValue(undefined);
    });
    afterEach(() => vi.restoreAllMocks());

    it("runs every minute and reconciles the runner's tasks", async () => {
        backupSchedulerService.configure();
        expect(mocks.cancelJob).toHaveBeenCalledWith("backup-reconcile");
        expect(mocks.scheduleJob).toHaveBeenCalledWith("backup-reconcile", "* * * * *", expect.any(Function), 120_000);

        const [job] = mocks.scheduleJob.mock.calls;
        assert.isDefined(job);
        await job[2]();

        // Backups, Test restores and restores that ended while no signal reached the worker.
        expect(mocks.reconcileOpenTasks).toHaveBeenCalledOnce();
    });

    it("logs a failed reconciliation of the runner's tasks", async () => {
        mocks.reconcileOpenTasks.mockRejectedValueOnce(new Error("database down"));

        await backupSchedulerService.reconcileRuns();

        expect(console.error).toHaveBeenCalledWith(
            "[BackupScheduler] Reconciling the backup runner's tasks failed.",
            new Error("database down"),
        );
    });

    it("retries a missed Backup on the same worker", async () => {
        vi.useFakeTimers();
        try {
            vi.setSystemTime(new Date("2026-07-16T03:00:00Z"));
            mocks.findPolicies.mockResolvedValue([
                {
                    id: "retry",
                    organizationId: "org",
                    kind: "DATABASE_LOGICAL",
                    schedule: "0 2 * * *",
                    createdAt: new Date("2026-07-01T00:00:00Z"),
                    runs: [],
                },
            ]);
            mocks.getJobs.mockReturnValue(["fastploy-backups-sweep", "backup-policy-retry"]);
            mocks.startScheduled.mockResolvedValue(undefined);
            mocks.startScheduled.mockRejectedValueOnce(new Error("temporary connection loss"));
            await backupSchedulerService.reconcile();
            expect(mocks.startScheduled).toHaveBeenCalledTimes(1);
            vi.advanceTimersByTime(60000);
            await backupSchedulerService.reconcile();
            expect(mocks.startScheduled).toHaveBeenCalledTimes(2);
        } finally {
            vi.useRealTimers();
        }
    });
});

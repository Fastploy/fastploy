const mocks = vi.hoisted(() => ({
    reconcileWork: vi.fn(),
    reconcileBlocking: vi.fn(),
    sweepNonces: vi.fn(),
    sweepSessions: vi.fn(),
    sweepReachability: vi.fn(),
    reconcileEntrances: vi.fn(),
    replanSteps: vi.fn(),
    computes: vi.fn(),
    inUse: vi.fn(),
    prune: vi.fn(),
    missingDefaults: vi.fn(),
    forgetSnapshots: vi.fn(),
    pruneRuntime: vi.fn(),
    pruneActivity: vi.fn(),
    pruneBuckets: vi.fn(),
    pruneOldActivity: vi.fn(),
    pruneRecords: vi.fn(),
    pooledApps: vi.fn(),
    execution: vi.fn(),
    prepare: vi.fn(),
    reconcile: vi.fn(),
    rotateCredentials: vi.fn(),
    followRegistries: vi.fn(),
    pruneRegistries: vi.fn(),
    measureStorage: vi.fn(),
    mirrorPostgres: vi.fn(),
    tempRoot: "/unused",
}));
vi.mock("@/server/adapters/db.client", () => ({
    default: { client: { compute: { findMany: mocks.computes }, app: { findMany: mocks.pooledApps } } },
}));
vi.mock("@/server/apps/app.service", () => ({ default: { getExtendedForExecution: mocks.execution } }));
vi.mock("@/server/apps/connection-pooler.service", () => ({
    default: { prepareDatabase: mocks.prepare, reconcile: mocks.reconcile },
}));
vi.mock("@/server/deployments/app-deployment.service", () => ({
    default: {
        forgetOldSnapshots: mocks.forgetSnapshots,
        withAppLock: (_appId: string, operation: () => Promise<unknown>) => operation(),
    },
}));
vi.mock("@/server/compute/compute-credentials.service", () => ({
    default: { rotate: mocks.rotateCredentials, followRegistries: mocks.followRegistries },
}));
vi.mock("@/server/builds/registry.service", () => ({ default: { pruneAll: mocks.pruneRegistries } }));
vi.mock("@/server/apps/postgres-image-mirror.service", () => ({ default: { ensureAll: mocks.mirrorPostgres } }));
vi.mock("@/server/compute/compute-storage-usage.service", () => ({ default: { measure: mocks.measureStorage } }));
vi.mock("./schedule.service", () => ({ default: { scheduleJob: vi.fn() } }));
vi.mock("@/server/runtime/runtime-record-retention.utils", () => ({ pruneRuntimeRecords: mocks.pruneRuntime }));
vi.mock("@/server/utils/rate-limit-bucket.utils", () => ({ pruneRateLimitBuckets: mocks.pruneBuckets }));
vi.mock("@/server/utils/activity-retention.utils", () => ({ pruneActivity: mocks.pruneOldActivity }));
vi.mock("@/server/utils/record-retention.utils", () => ({ pruneExpiredRecords: mocks.pruneRecords }));
vi.mock("@/server/compute/security-activity.service", () => ({ default: { prune: mocks.pruneActivity } }));
vi.mock("@/server/compute/traffic-blocking.service", () => ({ default: { reconcile: mocks.reconcileBlocking } }));
vi.mock("@/server/compute/agent-request.service", () => ({ default: { sweepExpired: mocks.sweepNonces } }));
vi.mock("@/server/compute/agent-session.service", () => ({ default: { sweep: mocks.sweepSessions } }));
vi.mock("@/server/compute/agent-work.service", () => ({ default: { reconcile: mocks.reconcileWork } }));
vi.mock("@/server/compute/server-reachability.service", () => ({ default: { sweep: mocks.sweepReachability } }));
vi.mock("@/server/compute/server-mesh.service", () => ({ default: { replanSteps: mocks.replanSteps } }));
vi.mock("@/server/compute/entrance.service", () => ({ default: { reconcile: mocks.reconcileEntrances } }));
vi.mock("@/server/compute/server-agent-update.service", () => ({ default: { platformVersionsInUse: mocks.inUse } }));
vi.mock("@/server/platform/platform-artifact.service", () => ({ default: { pruneReleases: mocks.prune } }));
vi.mock("@/server/utils/path.utils", () => ({
    PathUtils: {
        get tempDataRoot() {
            return mocks.tempRoot;
        },
    },
}));
vi.mock("@/server/backups/backup-policy.service", () => ({
    default: { backUpMissingDefaults: mocks.missingDefaults },
}));

import maintenanceTasksService from "@/server/platform/maintenance-tasks.service";
import maintenanceService from "./maintenance.service";
import scheduleService from "./schedule.service";

function cronJob(position: number) {
    const job = vi.mocked(scheduleService.scheduleJob).mock.calls[position];
    if (!job) throw new Error(`No cron job was scheduled at position ${position}.`);
    const [name, cron, callback] = job;
    return { name, cron, run: callback as () => Promise<void> };
}

beforeEach(() => {
    vi.resetAllMocks();
    mocks.computes.mockResolvedValue([{ id: "compute-a", environments: [{ id: "environment-a" }] }]);
    mocks.inUse.mockResolvedValue([]);
    mocks.prune.mockResolvedValue([]);
    mocks.missingDefaults.mockResolvedValue(undefined);
    mocks.forgetSnapshots.mockResolvedValue(0);
    mocks.pruneRuntime.mockResolvedValue({ artifacts: 0, specs: 0 });
    mocks.pruneActivity.mockResolvedValue(0);
});

it("logs a failed daily maintenance run instead of rejecting the cron callback", async () => {
    const log = vi.spyOn(console, "error").mockImplementation(() => undefined);
    mocks.forgetSnapshots.mockRejectedValue(new Error("database restarting"));
    maintenanceService.configureMaintenanceCronJobs();
    const { name, cron, run } = cronJob(0);
    expect([name, cron]).toEqual(["daily-maintenance", "0 6 * * *"]);
    await expect(run()).resolves.toBeUndefined();
    expect(log).toHaveBeenCalledWith("[Maintenance] Daily maintenance failed.", expect.any(Error));
});

it("runs each daily task even after an earlier one fails", async () => {
    const log = vi.spyOn(console, "error").mockImplementation(() => undefined);
    mocks.forgetSnapshots.mockRejectedValue(new Error("database restarting"));
    maintenanceService.configureMaintenanceCronJobs();

    await cronJob(0).run();

    // Once when the control plane starts, so a new release frees older ones before the next backup.
    expect(mocks.prune).toHaveBeenCalledTimes(2);
    // Security activity older than a year goes once a day.
    expect(mocks.pruneActivity).toHaveBeenCalledTimes(1);
    expect(log).toHaveBeenCalledTimes(1);
});

it("runs the daily temporary file cleanup with a day's margin", async () => {
    const cleanup = vi.spyOn(maintenanceTasksService, "deleteTempFiles").mockResolvedValue();
    onTestFinished(() => cleanup.mockRestore());
    maintenanceService.configureMaintenanceCronJobs();

    await cronJob(0).run();

    expect(cleanup).toHaveBeenCalledExactlyOnceWith(24 * 3_600_000);
});

it("removes stored platform releases except those still in use", async () => {
    mocks.inUse.mockResolvedValue(["0.9.0"]);
    mocks.prune.mockResolvedValue(["0.8.0", "0.8.1"]);
    const log = vi.spyOn(console, "log").mockImplementation(() => undefined);
    onTestFinished(() => log.mockRestore());
    await maintenanceService.pruneStoredReleases();
    expect(mocks.prune).toHaveBeenCalledWith(["0.9.0"]);
    expect(log).toHaveBeenCalledWith("[Maintenance] Removed stored platform releases 0.8.0, 0.8.1.");
});

it("clears the settings of old Deployments daily", async () => {
    const log = vi.spyOn(console, "log").mockImplementation(() => undefined);
    onTestFinished(() => log.mockRestore());
    mocks.forgetSnapshots.mockResolvedValue(3);
    mocks.pruneRuntime.mockResolvedValue({ artifacts: 8, specs: 2 });
    maintenanceService.configureMaintenanceCronJobs();

    await cronJob(0).run();

    expect(mocks.forgetSnapshots).toHaveBeenCalledOnce();
    expect(log.mock.calls).toEqual([
        ["[Maintenance] Cleared the settings of 3 old Deployments."],
        ["[Maintenance] Deleted 8 sealed bundles and 2 runtime specs nothing uses."],
    ]);
});

it("reconciles traffic blocking every ten minutes and logs a failure instead of rejecting", async () => {
    const log = vi.spyOn(console, "error").mockImplementation(() => undefined);
    onTestFinished(() => log.mockRestore());
    mocks.reconcileBlocking.mockRejectedValue(new Error("database restarting"));
    maintenanceService.configureMaintenanceCronJobs();
    const { name, cron, run } = cronJob(1);
    expect([name, cron]).toEqual(["traffic-blocking", "*/10 * * * *"]);
    await expect(run()).resolves.toBeUndefined();
    expect(log).toHaveBeenCalledWith("[Maintenance] Traffic blocking could not be reconciled.", expect.any(Error));
});

it("deletes expired Agent request nonces every ten minutes and logs a failure instead of rejecting", async () => {
    const log = vi.spyOn(console, "error").mockImplementation(() => undefined);
    onTestFinished(() => log.mockRestore());
    maintenanceService.configureMaintenanceCronJobs();
    const { name, cron, run } = cronJob(2);
    expect([name, cron]).toEqual(["agent-request-nonces", "*/10 * * * *"]);
    mocks.sweepNonces.mockResolvedValueOnce(3);
    await expect(run()).resolves.toBeUndefined();
    expect(mocks.sweepNonces).toHaveBeenCalledTimes(1);
    mocks.sweepNonces.mockRejectedValueOnce(new Error("database restarting"));
    await expect(run()).resolves.toBeUndefined();
    expect(log).toHaveBeenCalledWith("[Maintenance] Expired Agent request nonces were not deleted.", expect.any(Error));
});

it("closes lost Agent sessions every minute and logs a failure instead of rejecting", async () => {
    const log = vi.spyOn(console, "error").mockImplementation(() => undefined);
    onTestFinished(() => log.mockRestore());
    maintenanceService.configureMaintenanceCronJobs();
    const { name, cron, run } = cronJob(3);
    expect([name, cron]).toEqual(["agent-sessions", "* * * * *"]);
    mocks.sweepSessions.mockResolvedValueOnce(undefined);
    await expect(run()).resolves.toBeUndefined();
    expect(mocks.sweepSessions).toHaveBeenCalledTimes(1);
    mocks.sweepSessions.mockRejectedValueOnce(new Error("database restarting"));
    await expect(run()).resolves.toBeUndefined();
    expect(log).toHaveBeenCalledWith("[Maintenance] Lost Agent sessions were not closed.", expect.any(Error));
});

it("sends protocol 1 work again every 5 minutes and logs a failure instead of rejecting", async () => {
    const log = vi.spyOn(console, "error").mockImplementation(() => undefined);
    onTestFinished(() => log.mockRestore());
    maintenanceService.configureMaintenanceCronJobs();
    const { name, cron, run } = cronJob(4);
    expect([name, cron]).toEqual(["agent-work", "*/5 * * * *"]);
    mocks.reconcileWork.mockResolvedValueOnce(undefined);
    await expect(run()).resolves.toBeUndefined();
    expect(mocks.reconcileWork).toHaveBeenCalledTimes(1);
    mocks.reconcileWork.mockRejectedValueOnce(new Error("database restarting"));
    await expect(run()).resolves.toBeUndefined();
    expect(log).toHaveBeenCalledWith("[Maintenance] Agent work was not reconciled.", expect.any(Error));
});

it("probes reachability and advances mesh path changes every minute, one failure not stopping the other", async () => {
    const log = vi.spyOn(console, "error").mockImplementation(() => undefined);
    onTestFinished(() => log.mockRestore());
    maintenanceService.configureMaintenanceCronJobs();
    const { name, cron, run } = cronJob(5);
    expect([name, cron]).toEqual(["server-mesh", "* * * * *"]);
    mocks.sweepReachability.mockRejectedValueOnce(new Error("database restarting"));
    mocks.reconcileEntrances.mockResolvedValueOnce(undefined);
    mocks.replanSteps.mockResolvedValueOnce(undefined);
    await expect(run()).resolves.toBeUndefined();
    expect(mocks.replanSteps).toHaveBeenCalledTimes(1);
    // The entrances follow the probe's results, published even when this round's probe failed.
    expect(mocks.reconcileEntrances).toHaveBeenCalledTimes(1);
    expect(log).toHaveBeenCalledWith("[Maintenance] Servers' reachability was not probed.", expect.any(Error));
    mocks.reconcileEntrances.mockRejectedValueOnce(new Error("Cloudflare is down"));
    mocks.sweepReachability.mockResolvedValueOnce(undefined);
    mocks.replanSteps.mockRejectedValueOnce(new Error("database restarting"));
    await expect(run()).resolves.toBeUndefined();
    expect(log).toHaveBeenCalledWith("[Maintenance] Mesh path changes were not advanced.", expect.any(Error));
    expect(log).toHaveBeenCalledWith("[Maintenance] Entrances were not published.", expect.any(Error));
});

it("deletes ended rate limit buckets hourly and logs a failure instead of rejecting", async () => {
    const scheduleService = (await import("./schedule.service")).default;
    const log = vi.spyOn(console, "error").mockImplementation(() => undefined);
    onTestFinished(() => log.mockRestore());
    maintenanceService.configureMaintenanceCronJobs();
    const [, cron, callback] =
        vi.mocked(scheduleService.scheduleJob).mock.calls.find(([name]) => name === "rate-limit-buckets") ?? [];
    const prune = callback as () => Promise<void>;
    expect(cron).toBe("23 * * * *");
    mocks.pruneBuckets.mockResolvedValueOnce(3);
    await prune();
    expect(mocks.pruneBuckets).toHaveBeenCalledOnce();
    mocks.pruneBuckets.mockRejectedValueOnce(new Error("database restarting"));
    await expect(prune()).resolves.toBeUndefined();
    expect(log).toHaveBeenCalledWith("[Maintenance] Rate limit buckets could not be pruned.", expect.any(Error));
});

it("renews storage credentials hourly, places and cleans up registries, copies the PostgreSQL images into them, and measures Compute storage daily, logging a failure instead of rejecting", async () => {
    const scheduleService = (await import("./schedule.service")).default;
    const log = vi.spyOn(console, "error").mockImplementation(() => undefined);
    onTestFinished(() => log.mockRestore());
    maintenanceService.configureMaintenanceCronJobs();
    const job = (wanted: string) => {
        const [, cron, callback] =
            vi.mocked(scheduleService.scheduleJob).mock.calls.find(([name]) => name === wanted) ?? [];
        return { cron, run: callback as () => Promise<void> };
    };
    const rotation = job("compute-credentials");
    expect(rotation.cron).toBe("17 * * * *");
    mocks.rotateCredentials.mockRejectedValueOnce(new Error("database restarting"));
    await expect(rotation.run()).resolves.toBeUndefined();
    expect(log).toHaveBeenCalledWith("[Maintenance] Storage credentials were not renewed.", expect.any(Error));
    const placement = job("compute-registry");
    expect(placement.cron).toBe("* * * * *");
    mocks.followRegistries.mockRejectedValueOnce(new Error("database restarting"));
    await expect(placement.run()).resolves.toBeUndefined();
    expect(log).toHaveBeenCalledWith("[Maintenance] Registries were not placed.", expect.any(Error));
    const cleanup = job("registry-cleanup");
    expect(cleanup.cron).toBe("37 * * * *");
    mocks.pruneRegistries.mockRejectedValueOnce(new Error("database restarting"));
    await expect(cleanup.run()).resolves.toBeUndefined();
    expect(log).toHaveBeenCalledWith("[Maintenance] Registries were not cleaned up.", expect.any(Error));
    const mirror = job("postgres-images");
    expect(mirror.cron).toBe("*/10 * * * *");
    mocks.mirrorPostgres.mockRejectedValueOnce(new Error("database restarting"));
    await expect(mirror.run()).resolves.toBeUndefined();
    expect(log).toHaveBeenCalledWith("[Maintenance] PostgreSQL images were not copied.", expect.any(Error));
    const listing = job("compute-storage-usage");
    expect(listing.cron).toBe("29 4 * * *");
    mocks.measureStorage.mockRejectedValueOnce(new Error("bucket unreachable"));
    await expect(listing.run()).resolves.toBeUndefined();
    expect(log).toHaveBeenCalledWith("[Maintenance] Compute storage was not measured.", expect.any(Error));
});

it("deletes Activity past its retention daily and logs a failure instead of rejecting", async () => {
    const scheduleService = (await import("./schedule.service")).default;
    const log = vi.spyOn(console, "error").mockImplementation(() => undefined);
    onTestFinished(() => log.mockRestore());
    maintenanceService.configureMaintenanceCronJobs();
    const [, cron, callback] =
        vi.mocked(scheduleService.scheduleJob).mock.calls.find(([name]) => name === "activity-retention") ?? [];
    const prune = callback as () => Promise<void>;
    expect(cron).toBe("41 3 * * *");
    mocks.pruneOldActivity.mockResolvedValueOnce(2);
    await prune();
    expect(mocks.pruneOldActivity).toHaveBeenCalledOnce();
    mocks.pruneOldActivity.mockRejectedValueOnce(new Error("database restarting"));
    await expect(prune()).resolves.toBeUndefined();
    expect(log).toHaveBeenCalledWith("[Maintenance] Old Activity could not be deleted.", expect.any(Error));
});

it("deletes expired records daily and logs a failure instead of rejecting", async () => {
    const scheduleService = (await import("./schedule.service")).default;
    const log = vi.spyOn(console, "error").mockImplementation(() => undefined);
    onTestFinished(() => log.mockRestore());
    maintenanceService.configureMaintenanceCronJobs();
    const [, cron, callback] =
        vi.mocked(scheduleService.scheduleJob).mock.calls.find(([name]) => name === "record-retention") ?? [];
    const prune = callback as () => Promise<void>;
    expect(cron).toBe("47 3 * * *");
    mocks.pruneRecords.mockResolvedValueOnce({});
    await prune();
    expect(mocks.pruneRecords).toHaveBeenCalledOnce();
    mocks.pruneRecords.mockRejectedValueOnce(new Error("database restarting"));
    await expect(prune()).resolves.toBeUndefined();
    expect(log).toHaveBeenCalledWith("[Maintenance] Expired records could not be deleted.", expect.any(Error));
});

it("gives what lacks its default Backups them at startup and every 5 minutes, logging a failure instead of rejecting", async () => {
    const log = vi.spyOn(console, "error").mockImplementation(() => undefined);
    onTestFinished(() => log.mockRestore());
    maintenanceService.configureMaintenanceCronJobs();
    expect(mocks.missingDefaults).toHaveBeenCalledOnce();
    const [name, cron, run] =
        vi.mocked(scheduleService.scheduleJob).mock.calls.find(([name]) => name === "backup-defaults") ?? [];
    expect([name, cron]).toEqual(["backup-defaults", "*/5 * * * *"]);
    mocks.missingDefaults.mockRejectedValueOnce(new Error("database restarting"));
    await expect((run as () => Promise<void>)()).resolves.toBeUndefined();
    expect(mocks.missingDefaults).toHaveBeenCalledTimes(2);
    expect(log).toHaveBeenCalledWith("[Maintenance] Default Backups could not be checked.", expect.any(Error));
});

describe("connection poolers during an encryption key rotation", () => {
    afterEach(() => vi.unstubAllEnvs());

    it("runs only while the previous key is set", async () => {
        maintenanceService.configureMaintenanceCronJobs();
        expect(vi.mocked(scheduleService.scheduleJob).mock.calls.map(([name]) => name)).toEqual([
            "daily-maintenance",
            "traffic-blocking",
            "agent-request-nonces",
            "agent-sessions",
            "agent-work",
            "server-mesh",
            "compute-credentials",
            "compute-registry",
            "registry-cleanup",
            "postgres-images",
            "compute-storage-usage",
            "rate-limit-buckets",
            "activity-retention",
            "record-retention",
            "backup-defaults",
        ]);

        vi.mocked(scheduleService.scheduleJob).mockClear();
        vi.stubEnv("FP_ENCRYPTION_KEY_PREVIOUS", "old-key");
        mocks.pooledApps.mockRejectedValue(new Error("database restarting"));
        const log = vi.spyOn(console, "error").mockImplementation(() => undefined);
        onTestFinished(() => log.mockRestore());
        maintenanceService.configureMaintenanceCronJobs();
        const { name, cron, run } = cronJob(6);
        expect([name, cron]).toEqual(["pooler-encryption-key", "*/5 * * * *"]);
        await expect(run()).resolves.toBeUndefined();
        expect(log).toHaveBeenCalledWith(
            "[Maintenance] Connection poolers could not take the new key.",
            expect.any(Error),
        );
    });

    it("gives each pooled database the new key's password, and tries the ones that failed again later", async () => {
        const log = vi.spyOn(console, "log").mockImplementation(() => undefined);
        const error = vi.spyOn(console, "error").mockImplementation(() => undefined);
        onTestFinished(() => {
            log.mockRestore();
            error.mockRestore();
        });
        mocks.pooledApps.mockResolvedValue([{ id: "db-a" }, { id: "db-b" }]);
        mocks.execution.mockImplementation(async (id: string) => ({ id }));
        mocks.prepare.mockImplementation(async ({ id }: { id: string }) => {
            if (id === "db-b") throw new Error("Start db-b and try again.");
        });

        await maintenanceService.followEncryptionKey();

        expect(mocks.pooledApps).toHaveBeenCalledWith({
            where: { appType: "POSTGRES", connectionPooling: true, deletionStatus: null },
            select: { id: true },
        });
        expect(mocks.execution.mock.calls).toEqual([["db-a"], ["db-b"]]);
        expect(mocks.reconcile.mock.calls).toEqual([[{ id: "db-a" }]]);
        expect(error).toHaveBeenCalledWith(
            "[Maintenance] Connection pooling of App db-b could not take the new key yet.",
            expect.any(Error),
        );
        expect(log).not.toHaveBeenCalled();

        mocks.prepare.mockResolvedValue(undefined);
        await maintenanceService.followEncryptionKey();
        expect(log).toHaveBeenCalledWith("[Maintenance] 2 connection poolers use the new key.");
    });
});

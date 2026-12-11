const mocks = vi.hoisted(() => ({
    scheduleJob: vi.fn(),
    follow: vi.fn<(appId: string) => Promise<string[]>>(),
    openApps: vi.fn<() => Promise<string[]>>(),
    openAppsOf: vi.fn<(serverId: string, replicaIds?: string[]) => Promise<string[]>>(),
    stoppedAppsOf: vi.fn<(serverId: string, replicaIds?: string[]) => Promise<string[]>>(),
    tidy: vi.fn(),
    rollBackStopped: vi.fn(),
    computes: vi.fn(),
    reconcileDeployments: vi.fn(),
    resumeBuildWaiters: vi.fn(),
    reconcileStacks: vi.fn(),
    relocateAll: vi.fn(),
    placeCronJobs: vi.fn(),
    reconcileMoves: vi.fn(),
    reconcileOwnership: vi.fn(),
    reconcileRecoveries: vi.fn(),
    moves: { appsStopped: vi.fn(), serverConnected: vi.fn() },
    restores: { appsStopped: vi.fn(), serverConnected: vi.fn() },
    upgrades: { appsStopped: vi.fn() },
    sealMissing: vi.fn(),
}));
vi.mock("@/server/deployments/deployment-sealing.service", () => ({ default: { sealMissing: mocks.sealMissing } }));
vi.mock("@/server/runtime/volume-move.service", () => ({
    default: { reconcileOpen: mocks.reconcileMoves, ...mocks.moves },
}));
vi.mock("@/server/runtime/volume-relocation.service", () => ({
    default: { reconcileOwnership: mocks.reconcileOwnership, reconcileOpen: mocks.reconcileRecoveries },
}));
vi.mock("@/server/backups/volume-restore.service", () => ({ default: mocks.restores }));
vi.mock("@/server/apps/postgres-upgrade.service", () => ({ default: mocks.upgrades }));
vi.mock("@/server/runtime/drain.service", () => ({ default: { relocateAll: mocks.relocateAll } }));
vi.mock("@/server/runtime/cron-job-placement.service", () => ({ default: { reconcileAll: mocks.placeCronJobs } }));
vi.mock("./schedule.service", () => ({ default: { scheduleJob: mocks.scheduleJob } }));
vi.mock("@/server/runtime/rollout.service", () => ({
    default: {
        follow: mocks.follow,
        openApps: mocks.openApps,
        openAppsOf: mocks.openAppsOf,
        stoppedAppsOf: mocks.stoppedAppsOf,
        tidy: mocks.tidy,
    },
}));
vi.mock("@/server/deployments/deployment-cancel.service", () => ({
    default: { rollBackStopped: mocks.rollBackStopped },
}));
vi.mock("@/server/adapters/db.client", () => ({ default: { client: { compute: { findMany: mocks.computes } } } }));
vi.mock("@/server/apps/app.service", () => ({
    default: {
        reconcileDeploymentsForCompute: mocks.reconcileDeployments,
        resumeBuildWaiters: mocks.resumeBuildWaiters,
    },
}));
vi.mock("./stack-deployment-runner.service", () => ({ default: { reconcile: mocks.reconcileStacks } }));

import runtimeReconcilerService from "./runtime-reconciler.service";

/** The Apps whose rollout each pass followed, in order. */
const followed = () => mocks.follow.mock.calls.map(([appId]) => appId);

beforeEach(() => {
    vi.clearAllMocks();
    mocks.follow.mockResolvedValue([]);
    mocks.openApps.mockResolvedValue([]);
    mocks.openAppsOf.mockResolvedValue([]);
    mocks.stoppedAppsOf.mockResolvedValue([]);
    mocks.computes.mockResolvedValue([]);
});
afterEach(() => vi.restoreAllMocks());

describe("the runtime reconciler", () => {
    it("follows open rollouts every five seconds and runs what waits for a Compute every minute", async () => {
        runtimeReconcilerService.configure();

        const jobs = new Map(mocks.scheduleJob.mock.calls.map(([name, cron, run]) => [name, { cron, run }]));
        expect(jobs.get("runtime-rollouts")?.cron).toBe("*/5 * * * * *");
        expect(jobs.get("runtime-deployments")?.cron).toBe("* * * * *");
        await jobs.get("runtime-rollouts")?.run();
        expect(mocks.openApps).toHaveBeenCalledOnce();
        await jobs.get("runtime-deployments")?.run();
        expect(mocks.computes).toHaveBeenCalledOnce();
        expect(jobs.get("cron-job-placement")?.cron).toBe("*/10 * * * * *");
        await jobs.get("cron-job-placement")?.run();
        expect(mocks.placeCronJobs).toHaveBeenCalledOnce();
        expect(jobs.get("volume-moves")?.cron).toBe("*/10 * * * * *");
        await jobs.get("volume-moves")?.run();
        expect(mocks.reconcileMoves).toHaveBeenCalledOnce();
    });

    it("runs one pass of an App at a time; asked during a pass, it runs exactly one more", async () => {
        const first = Promise.withResolvers<string[]>();
        mocks.follow.mockReturnValueOnce(first.promise);

        const pass = runtimeReconcilerService.follow("app-a");
        const again = runtimeReconcilerService.follow("app-a");
        const andAgain = runtimeReconcilerService.follow("app-a");
        // Another App's rollout does not wait for it.
        await runtimeReconcilerService.follow("app-b");
        expect(followed()).toEqual(["app-a", "app-b"]);
        expect(again).toBe(pass);
        expect(andAgain).toBe(pass);

        first.resolve([]);
        await pass;
        expect(followed()).toEqual(["app-a", "app-b", "app-a"]);

        // Once its passes ended, the next follow starts a pass of its own.
        await runtimeReconcilerService.follow("app-a");
        expect(followed()).toEqual(["app-a", "app-b", "app-a", "app-a"]);
    });

    it("rolls back each Deployment a pass stopped, one after another, before the next pass", async () => {
        mocks.follow.mockResolvedValueOnce(["d-1", "d-2"]);

        await runtimeReconcilerService.follow("app-a");

        expect(mocks.rollBackStopped.mock.calls).toEqual([
            ["app-a", "d-1"],
            ["app-a", "d-2"],
        ]);
    });

    it("logs a pass that failed, rolls nothing back, and follows the App again later", async () => {
        const error = vi.spyOn(console, "error").mockImplementation(() => undefined);
        const failure = new Error("database unavailable");
        mocks.follow.mockRejectedValueOnce(failure);

        await expect(runtimeReconcilerService.follow("app-a")).resolves.toBeUndefined();

        expect(error).toHaveBeenCalledWith("[Rollout] The rollout of App app-a did not advance.", failure);
        expect(mocks.rollBackStopped).not.toHaveBeenCalled();
        await runtimeReconcilerService.follow("app-a");
        expect(followed()).toEqual(["app-a", "app-a"]);
    });

    it("follows the rollouts of the Apps whose Replicas a Server's report changed", async () => {
        mocks.openAppsOf.mockResolvedValueOnce(["app-a", "app-b"]).mockResolvedValueOnce([]);

        await runtimeReconcilerService.replicasChanged("server-1", ["replica-1"]);
        await runtimeReconcilerService.replicasChanged("server-2");

        expect(mocks.openAppsOf.mock.calls).toEqual([
            ["server-1", ["replica-1"]],
            ["server-2", undefined],
        ]);
        expect(followed()).toEqual(["app-a", "app-b"]);
    });

    it("takes the restores, moves and upgrades on that wait for the Apps whose containers stopped", async () => {
        const waiting = [mocks.restores, mocks.moves, mocks.upgrades];
        mocks.openAppsOf.mockResolvedValue(["app-a"]);

        await runtimeReconcilerService.replicasChanged("server-1", ["replica-1"]);
        for (const { appsStopped } of waiting) expect(appsStopped).not.toHaveBeenCalled();

        mocks.stoppedAppsOf.mockResolvedValue(["app-b"]);
        await runtimeReconcilerService.replicasChanged("server-1", ["replica-2"]);

        expect(mocks.stoppedAppsOf).toHaveBeenLastCalledWith("server-1", ["replica-2"]);
        for (const { appsStopped } of waiting) expect(appsStopped).toHaveBeenCalledExactlyOnceWith(["app-b"]);
        expect(followed()).toEqual(["app-a", "app-a"]);
    });

    it("seals running Deployments to a Server that connects, and starts the Apps a restore or move stopped there", async () => {
        await runtimeReconcilerService.serverConnected("server-1");

        for (const connected of [mocks.sealMissing, mocks.restores.serverConnected, mocks.moves.serverConnected])
            expect(connected).toHaveBeenCalledExactlyOnceWith("server-1");
    });

    it("follows every open rollout on a tick, moves Replicas off Servers they must leave, then tidies", async () => {
        mocks.openApps.mockResolvedValue(["app-a", "app-b"]);

        await runtimeReconcilerService.tick();

        expect(followed()).toEqual(["app-a", "app-b"]);
        expect(mocks.relocateAll).toHaveBeenCalledOnce();
        expect(mocks.tidy).toHaveBeenCalledOnce();
        expect(mocks.relocateAll.mock.invocationCallOrder[0]).toBeGreaterThan(
            Math.max(...mocks.follow.mock.invocationCallOrder),
        );
        expect(mocks.tidy.mock.invocationCallOrder[0]).toBeGreaterThan(
            mocks.relocateAll.mock.invocationCallOrder[0] ?? Number.POSITIVE_INFINITY,
        );
    });

    it("tidies after a tick's earlier steps failed, and recovers lost Servers after their owners did", async () => {
        const logged = vi.spyOn(console, "error").mockImplementation(() => undefined);
        const failure = new Error("database unavailable");
        mocks.openApps.mockRejectedValue(failure);
        mocks.relocateAll.mockRejectedValueOnce(failure);
        mocks.reconcileOwnership.mockRejectedValueOnce(failure);

        await runtimeReconcilerService.tick();
        await runtimeReconcilerService.recoverLostServers();

        expect(mocks.tidy).toHaveBeenCalledOnce();
        expect(mocks.reconcileRecoveries).toHaveBeenCalledOnce();
        for (const what of ["rollouts were not followed", "Replicas were not moved", "owners were not settled"])
            expect(logged).toHaveBeenCalledWith(expect.stringContaining(what), failure);
    });

    it("rolls back the other Deployments a pass stopped past one that fails", async () => {
        vi.spyOn(console, "error").mockImplementation(() => undefined);
        mocks.follow.mockResolvedValueOnce(["d-1", "d-2"]);
        mocks.rollBackStopped.mockRejectedValueOnce(new Error("App is busy"));

        await runtimeReconcilerService.follow("app-a");

        expect(mocks.rollBackStopped).toHaveBeenLastCalledWith("app-a", "d-2");
    });

    it("runs queued Deployments, build waits and Stack deployments of every Compute, past one that fails", async () => {
        const error = vi.spyOn(console, "error").mockImplementation(() => undefined);
        const failure = new Error("Compute unreachable");
        mocks.computes.mockResolvedValue([{ id: "compute-1" }, { id: "compute-2" }]);
        mocks.reconcileDeployments.mockRejectedValueOnce(failure);

        await runtimeReconcilerService.reconcileDeployments();

        expect(mocks.computes).toHaveBeenCalledWith({
            where: { status: { not: "DECOMMISSIONING" } },
            select: { id: true },
        });
        expect(mocks.reconcileDeployments.mock.calls).toEqual([
            ["compute-1", { includeBuilding: false }],
            ["compute-2", { includeBuilding: false }],
        ]);
        expect(error).toHaveBeenCalledWith("[Rollout] Deployments of Compute compute-1 were not reconciled.", failure);
        // Deployments waiting for another App's build resume once it ended, also when nothing saw it end.
        expect(mocks.resumeBuildWaiters).toHaveBeenCalledExactlyOnceWith({
            app: { environment: { computeId: "compute-2" } },
            buildWaitsFor: { status: { notIn: ["PENDING", "BUILDING"] } },
        });
        expect(mocks.reconcileStacks).toHaveBeenCalledExactlyOnceWith("compute-2");
    });
});

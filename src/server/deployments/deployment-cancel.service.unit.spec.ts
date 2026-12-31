const mocks = vi.hoisted(() => ({
    request: vi.fn(),
    requestById: vi.fn(),
    applied: vi.fn(),
    app: vi.fn(),
    stack: vi.fn(),
    stackDeployment: vi.fn(),
    stackDeploymentUpdate: vi.fn(),
    stackMembersUpdate: vi.fn(),
    markCancelled: vi.fn(),
    reopen: vi.fn(),
    cancelBuild: vi.fn(),
    startsWith: vi.fn(),
    reconcileUpgrade: vi.fn(),
    newestRollout: vi.fn(),
    stopAll: vi.fn(),
    previous: vi.fn(),
    reserveRollback: vi.fn(),
    buildAndDeploy: vi.fn(),
    report: vi.fn(),
    dlog: vi.fn(),
    changes: vi.fn(),
    createApps: vi.fn(),
    keyScope: vi.fn(),
    lock: vi.fn(),
    tx: {} as Record<string, unknown>,
}));
// The transaction that reserves a rollback: the App's lock, then what the App's newest request is.
mocks.tx = {
    app: { findUniqueOrThrow: mocks.app },
    $executeRaw: mocks.lock,
    appDeployment: { findFirst: (query: unknown) => mocks.request(query) },
};
vi.mock("../adapters/db.client", () => ({
    default: {
        client: {
            appDeployment: {
                findFirst: (query: { where: { status?: string } }) =>
                    query.where.status === "APPLIED" ? mocks.previous(query) : mocks.request(query),
                findUnique: mocks.requestById,
                findMany: mocks.applied,
            },
            $transaction: (operation: (tx: unknown) => Promise<unknown>) => operation(mocks.tx),
            rollout: { findFirst: mocks.newestRollout, updateMany: vi.fn() },
            app: { findUniqueOrThrow: mocks.app },
            stack: { findFirst: mocks.stack },
            stackDeployment: { findFirst: mocks.stackDeployment, updateMany: mocks.stackDeploymentUpdate },
            stackDeploymentApp: { updateMany: mocks.stackMembersUpdate },
        },
    },
}));
vi.mock("./app-deployment.service", () => ({
    default: {
        markCancelled: mocks.markCancelled,
        reopenCancelledRollout: mocks.reopen,
        reserveRetryInTransaction: mocks.reserveRollback,
        withAppLock: (_appId: string, operation: () => Promise<unknown>) => operation(),
    },
}));
// A deploy a person waits on answers as started while it retries, as appService.requestDeploy does.
vi.mock("../apps/app.service", async () => {
    const { startedAnyway } = await import("@/shared/model/service.exception.model");
    return {
        default: {
            requestDeploy: async (...args: unknown[]) =>
                Promise.resolve(mocks.buildAndDeploy(...args)).catch(startedAnyway),
        },
    };
});
vi.mock("../apps/database-upgrade.service", () => ({
    default: { startsWith: mocks.startsWith, reconcile: mocks.reconcileUpgrade },
}));
vi.mock("../runtime/rollout.service", () => ({ default: { stopAll: mocks.stopAll } }));
vi.mock("../builds/build.service", () => ({
    default: { cancelBuild: mocks.cancelBuild },
}));
vi.mock("../connections/github-deployment.service", () => ({ default: { reportAppDeployment: mocks.report } }));
vi.mock("./deployment-logs.service", () => ({ dlog: mocks.dlog }));
vi.mock("../utils/live-changes.utils", () => ({ liveChanges: { publish: mocks.changes } }));
vi.mock("../utils/shared-authorization.utils", () => ({
    ensureCreateAppInProject: mocks.createApps,
    ensureKeyScope: mocks.keyScope,
}));

import { DeploymentRetryingError } from "@/shared/model/service.exception.model";
import { rolloutSignal } from "../signals/rollout.signal";
import deploymentCancelService from "./deployment-cancel.service";

/** The App's newest rollout is of `deploymentId`: the App runs it, or still rolls it out. */
const rolledOut = (deploymentId: string) => mocks.newestRollout.mockResolvedValue({ deploymentId });
const rollbackIds = () => mocks.reserveRollback.mock.calls.map((call) => call[3]);

beforeEach(() => {
    vi.clearAllMocks();
    mocks.app.mockResolvedValue({ environmentId: "env-1" });
    mocks.markCancelled.mockResolvedValue(true);
    mocks.applied.mockResolvedValue([]);
    mocks.newestRollout.mockResolvedValue(null);
    mocks.previous.mockResolvedValue({ id: "d-1" });
});

describe("cancelling a Deployment before its rollout", () => {
    it("cancels a queued or building request, stops its own running Build and tells everyone", async () => {
        mocks.request.mockResolvedValue({ status: "BUILDING" });

        await deploymentCancelService.cancel("app-a", "d-2", "Alex");

        expect(mocks.markCancelled).toHaveBeenCalledWith("app-a", "d-2", "Alex", ["PENDING", "BUILDING"]);
        expect(mocks.dlog).toHaveBeenCalledWith("d-2", "Cancelled by Alex.");
        expect(mocks.report).toHaveBeenCalledWith("d-2");
        // Open pages read what the App runs now.
        expect(mocks.changes).toHaveBeenCalledWith({ topic: "app", id: "app-a" });
        await vi.waitFor(() => expect(mocks.cancelBuild).toHaveBeenCalledExactlyOnceWith("d-2"));
        // Nothing of it rolled out: the App's newest rollout is of no Deployment here.
        await vi.waitFor(() =>
            expect(mocks.newestRollout).toHaveBeenCalledWith({
                where: { appId: "app-a" },
                orderBy: { startedAt: "desc" },
                select: { deploymentId: true },
            }),
        );
        expect(mocks.buildAndDeploy).not.toHaveBeenCalled();
        expect(mocks.stopAll).not.toHaveBeenCalled();
    });

    it("rolls back a rollout a run in flight started after the request was cancelled", async () => {
        mocks.request.mockResolvedValue({ status: "PENDING" });
        rolledOut("d-2");

        await deploymentCancelService.cancel("app-a", "d-2", "Alex");

        await vi.waitFor(() => expect(mocks.buildAndDeploy).toHaveBeenCalled());
        expect(mocks.reserveRollback).toHaveBeenCalledWith(mocks.tx, "app-a", "d-1", rollbackIds()[0], {
            trigger: "cancel",
            triggeredBy: "Alex",
        });
    });

    it("logs what it could not undo instead of failing the cancellation", async () => {
        mocks.request.mockResolvedValue({ status: "PENDING" });
        mocks.cancelBuild.mockRejectedValueOnce(new Error("Agent offline"));
        const error = vi.spyOn(console, "error").mockImplementation(() => undefined);
        onTestFinished(() => error.mockRestore());

        await deploymentCancelService.cancel("app-a", "d-1", "Alex");

        await vi.waitFor(() =>
            expect(mocks.dlog).toHaveBeenCalledWith("d-1", "[WARN] Stopping what it started failed: Agent offline"),
        );
        expect(mocks.reopen).not.toHaveBeenCalled();
    });

    it("lets a rollout a run in flight started go on when the version before cannot come back", async () => {
        mocks.request.mockResolvedValue({ status: "PENDING" });
        rolledOut("d-2");
        mocks.buildAndDeploy.mockRejectedValueOnce(new Error("Agent offline"));
        const error = vi.spyOn(console, "error").mockImplementation(() => undefined);
        onTestFinished(() => error.mockRestore());

        await deploymentCancelService.cancel("app-a", "d-2", "Alex");

        await vi.waitFor(() => expect(mocks.reopen).toHaveBeenCalledWith("app-a", "d-2"));
        expect(rolloutSignal.publish).toHaveBeenCalledWith({ appId: "app-a", deploymentId: "d-2" });
        await vi.waitFor(() =>
            expect(mocks.dlog).toHaveBeenCalledWith(
                "d-2",
                "[WARN] Stopping what it started failed: The Deployment could not be cancelled and rolls out on: Agent offline",
            ),
        );
    });

    it("cancels the rollout instead when the request started it meanwhile", async () => {
        mocks.request.mockResolvedValueOnce({ status: "PENDING" }).mockResolvedValue({ status: "DEPLOYING" });
        mocks.markCancelled.mockResolvedValueOnce(false).mockResolvedValue(true);

        await deploymentCancelService.cancel("app-a", "d-1", "Alex");

        expect(mocks.markCancelled).toHaveBeenLastCalledWith("app-a", "d-1", "Alex", ["DEPLOYING"]);
    });

    it("refuses a Deployment that ended or does not exist", async () => {
        mocks.request.mockResolvedValueOnce({ status: "APPLIED" });
        await expect(deploymentCancelService.cancel("app-a", "d-1", "Alex")).rejects.toThrow(
            "This Deployment already finished.",
        );
        mocks.request.mockResolvedValueOnce({ status: "SOMETHING" });
        await expect(deploymentCancelService.cancel("app-a", "d-1", "Alex")).rejects.toThrow(
            "This Deployment already ended.",
        );
        mocks.request.mockResolvedValueOnce(null);
        await expect(deploymentCancelService.cancel("app-a", "d-1", "Alex")).rejects.toThrow(
            "The requested resource was not found.",
        );
        expect(mocks.markCancelled).not.toHaveBeenCalled();
    });
});

describe("cancelling a rollout", () => {
    beforeEach(() => mocks.request.mockResolvedValue({ status: "DEPLOYING" }));

    it("rolls back to the newest Deployment that finished, settings and all, as a new rollback Deployment", async () => {
        rolledOut("d-3");

        await deploymentCancelService.cancel("app-a", "d-3", "Alex");

        expect(mocks.previous).toHaveBeenCalledWith({
            where: { appId: "app-a", status: "APPLIED", id: { not: "d-3" } },
            orderBy: { sequence: "desc" },
            select: { id: true },
        });
        const [rollbackId] = rollbackIds();
        expect(mocks.reserveRollback).toHaveBeenCalledWith(mocks.tx, "app-a", "d-1", rollbackId, {
            trigger: "cancel",
            triggeredBy: "Alex",
        });
        // The same path a deploy takes: Service ports, AppDomains, Volumes and Cron jobs follow the snapshot.
        expect(mocks.buildAndDeploy).toHaveBeenCalledWith("app-a", false, rollbackId);
        expect(mocks.dlog).toHaveBeenCalledWith("d-3", `Rolling back to Deployment d-1 as Deployment ${rollbackId}.`);
        expect(mocks.dlog).toHaveBeenCalledWith("d-3", "Cancelled by Alex.");
        expect(mocks.changes).toHaveBeenCalledWith({ topic: "app", id: "app-a" });
        expect(mocks.stopAll).not.toHaveBeenCalled();
        expect(mocks.reopen).not.toHaveBeenCalled();
    });

    it("leaves a database to the upgrade its Deployment belongs to, which goes back at once", async () => {
        rolledOut("d-3");
        mocks.startsWith.mockResolvedValueOnce("upgrade-1").mockResolvedValueOnce("upgrade-1");
        mocks.reconcileUpgrade.mockResolvedValue(undefined);
        await deploymentCancelService.cancel("app-a", "d-3", "Alex");
        expect(mocks.reconcileUpgrade).toHaveBeenCalledExactlyOnceWith("upgrade-1");
        expect(mocks.reserveRollback).not.toHaveBeenCalled();
        expect(mocks.reopen).not.toHaveBeenCalled();
    });

    it("leaves a first Deployment not running, and touches nothing another one replaced", async () => {
        mocks.previous.mockResolvedValue(null);
        rolledOut("d-1");
        await deploymentCancelService.cancel("app-a", "d-1", "Alex");
        expect(mocks.stopAll).toHaveBeenCalledWith("app-a");
        expect(mocks.dlog).toHaveBeenCalledWith(
            "d-1",
            "Nothing ran before this Deployment, so the App is not running now.",
        );
        expect(mocks.buildAndDeploy).not.toHaveBeenCalled();

        vi.clearAllMocks();
        mocks.markCancelled.mockResolvedValue(true);
        mocks.app.mockResolvedValue({ environmentId: "env-1" });
        rolledOut("d-2");
        await deploymentCancelService.cancel("app-a", "d-1", "Alex");
        expect(mocks.previous).not.toHaveBeenCalled();
        expect(mocks.stopAll).not.toHaveBeenCalled();
    });

    it("says the rollout finished first, and changes nothing", async () => {
        mocks.markCancelled.mockResolvedValue(false);
        mocks.requestById.mockResolvedValueOnce({ status: "APPLIED" }).mockResolvedValueOnce(null);

        await expect(deploymentCancelService.cancel("app-a", "d-1", "Alex")).rejects.toThrow(
            "This Deployment already finished.",
        );
        await expect(deploymentCancelService.cancel("app-a", "d-1", "Alex")).rejects.toThrow(
            "This Deployment already ended.",
        );
        expect(mocks.newestRollout).not.toHaveBeenCalled();
    });

    it("cancels a rollout whose rollback the worker tries again, without reopening it", async () => {
        rolledOut("d-3");
        mocks.buildAndDeploy.mockImplementationOnce(async (_appId: string, _force: boolean, rollbackId: string) => {
            throw new DeploymentRetryingError(rollbackId, new Error("Agent offline"));
        });
        await deploymentCancelService.cancel("app-a", "d-3", "Alex");
        expect(mocks.reopen).not.toHaveBeenCalled();
        expect(rolloutSignal.publish).not.toHaveBeenCalled();
        expect(mocks.dlog).toHaveBeenCalledWith("d-3", "Cancelled by Alex.");
    });

    it("lets a rollout go on, followed again, when the rollback or the stop fails", async () => {
        rolledOut("d-3");
        mocks.buildAndDeploy.mockRejectedValueOnce(new Error("Agent offline"));
        await expect(deploymentCancelService.cancel("app-a", "d-3", "Alex")).rejects.toThrow(
            "The Deployment could not be cancelled and rolls out on: Agent offline",
        );
        expect(mocks.reopen).toHaveBeenCalledWith("app-a", "d-3");
        expect(rolloutSignal.publish).toHaveBeenCalledWith({ appId: "app-a", deploymentId: "d-3" });

        mocks.previous.mockResolvedValue(null);
        mocks.stopAll.mockRejectedValueOnce(new Error("Compute unreachable"));
        await expect(deploymentCancelService.cancel("app-a", "d-3", "Alex")).rejects.toThrow(
            "The Deployment could not be cancelled and rolls out on: Compute unreachable",
        );
        expect(mocks.reopen).toHaveBeenCalledTimes(2);
        expect(mocks.report).not.toHaveBeenCalled();
    });
});

describe("rolling back a rollout whose new Replica stopped", () => {
    /**
     * The App's newest request, the failed Deployment unless a newer one was requested since; and what started the
     * failed one.
     */
    const newest = (id: string, trigger = "deploy") => {
        mocks.request.mockResolvedValue({ id });
        mocks.requestById.mockResolvedValue({ trigger });
    };

    beforeEach(() => newest("d-3"));

    it("runs the newest other Deployment that finished again as a rollback, and tells open pages", async () => {
        rolledOut("d-3");

        await deploymentCancelService.rollBackStopped("app-a", "d-3");

        expect(mocks.requestById).toHaveBeenCalledWith({ where: { id: "d-3" }, select: { trigger: true } });
        expect(mocks.request).toHaveBeenCalledWith({
            where: { appId: "app-a" },
            orderBy: { sequence: "desc" },
            select: { id: true },
        });
        // Never the failed Deployment itself, which a restart may have rolled out again after it finished.
        expect(mocks.previous).toHaveBeenCalledWith(
            expect.objectContaining({ where: { appId: "app-a", status: "APPLIED", id: { not: "d-3" } } }),
        );
        const [rollbackId] = rollbackIds();
        expect(mocks.reserveRollback).toHaveBeenCalledWith(mocks.tx, "app-a", "d-1", rollbackId, {
            trigger: "rollback",
            triggeredBy: null,
        });
        expect(mocks.buildAndDeploy).toHaveBeenCalledWith("app-a", false, rollbackId);
        expect(mocks.dlog).toHaveBeenCalledWith("d-3", `Rolling back to Deployment d-1 as Deployment ${rollbackId}.`);
        expect(mocks.changes).toHaveBeenCalledWith({ topic: "app", id: "app-a" });
        // It failed; nothing about it was cancelled.
        expect(mocks.markCancelled).not.toHaveBeenCalled();
        expect(mocks.report).not.toHaveBeenCalled();
    });

    it("reads the App's newest request inside the transaction that reserves the rollback, once it holds the App", async () => {
        rolledOut("d-3");

        await deploymentCancelService.rollBackStopped("app-a", "d-3");

        // A request a Stack or a Volume move reserves meanwhile takes the same lock: it is seen, never replaced.
        const [lockOrder] = mocks.lock.mock.invocationCallOrder;
        const newestOrder = mocks.request.mock.invocationCallOrder.at(-1) ?? 0;
        expect(lockOrder).toBeLessThan(newestOrder);
        expect(newestOrder).toBeLessThan(mocks.reserveRollback.mock.invocationCallOrder[0] ?? 0);
    });

    it("never restarts an App stopped before the recovery pass", async () => {
        rolledOut("d-3");
        mocks.app.mockResolvedValue({ desiredState: "STOPPED" });
        await deploymentCancelService.rollBackStopped("app-a", "d-3");
        expect(mocks.reserveRollback).not.toHaveBeenCalled();
        expect(mocks.buildAndDeploy).not.toHaveBeenCalled();
    });

    it("leaves a newer request alone, even one still building that the App does not run yet", async () => {
        rolledOut("d-3");
        newest("d-4");

        await deploymentCancelService.rollBackStopped("app-a", "d-3");

        expect(mocks.reserveRollback).not.toHaveBeenCalled();
        expect(mocks.buildAndDeploy).not.toHaveBeenCalled();
        expect(mocks.dlog).toHaveBeenCalledWith(
            "d-3",
            "A newer Deployment was requested meanwhile, so this one does not roll the App back.",
        );
    });

    it("never rolls back a rollback, or a cancel's, so a version that cannot run in the Environment ends there", async () => {
        for (const trigger of ["rollback", "cancel"]) {
            rolledOut("d-3");
            newest("d-3", trigger);
            await deploymentCancelService.rollBackStopped("app-a", "d-3");
        }

        expect(mocks.previous).not.toHaveBeenCalled();
        expect(mocks.buildAndDeploy).not.toHaveBeenCalled();
    });

    it("leaves a Deployment the App no longer runs alone, and a first one as it is", async () => {
        rolledOut("d-4");
        await deploymentCancelService.rollBackStopped("app-a", "d-3");
        expect(mocks.previous).not.toHaveBeenCalled();

        rolledOut("d-1");
        newest("d-1");
        mocks.previous.mockResolvedValue(null);
        await deploymentCancelService.rollBackStopped("app-a", "d-1");
        expect(mocks.buildAndDeploy).not.toHaveBeenCalled();
        // Unlike a cancel, a failed first Deployment keeps its Replicas, and what they print.
        expect(mocks.stopAll).not.toHaveBeenCalled();
    });

    it("says in the failed Deployment's log why it could not roll back", async () => {
        const error = vi.spyOn(console, "error").mockImplementation(() => undefined);
        onTestFinished(() => error.mockRestore());
        rolledOut("d-3");
        mocks.reserveRollback.mockRejectedValueOnce(new Error("The database refused the rollback."));

        await deploymentCancelService.rollBackStopped("app-a", "d-3");

        expect(mocks.dlog).toHaveBeenCalledWith(
            "d-3",
            "[WARN] Rolling back failed: The database refused the rollback.",
        );
        expect(error).toHaveBeenCalledWith("[Rollout] Deployment d-3 could not be rolled back.", expect.any(Error));
        expect(mocks.buildAndDeploy).not.toHaveBeenCalled();
    });
});

describe("stopping a Build", () => {
    it("cancels the Deployment it builds for, and stops one whose Deployment moved on", async () => {
        mocks.request
            .mockResolvedValueOnce({ id: "d-1", status: "BUILDING" })
            .mockResolvedValueOnce({ status: "BUILDING" });
        await deploymentCancelService.cancelBuild("app-a", "b0123456789ab", "Alex");
        expect(mocks.request).toHaveBeenNthCalledWith(1, {
            where: { appId: "app-a", buildJobName: "b0123456789ab", buildState: { not: null } },
            select: { id: true, status: true },
        });
        expect(mocks.markCancelled).toHaveBeenCalledWith("app-a", "d-1", "Alex", ["PENDING", "BUILDING"]);

        mocks.request.mockResolvedValueOnce({ id: "d-0", status: "ERROR" });
        await deploymentCancelService.cancelBuild("app-a", "b00000000000a", "Alex");
        expect(mocks.cancelBuild).toHaveBeenLastCalledWith("d-0");

        mocks.request.mockResolvedValueOnce(null);
        vi.mocked(mocks.cancelBuild).mockClear();
        await deploymentCancelService.cancelBuild("app-a", "b-gone", "Alex");
        expect(mocks.cancelBuild).not.toHaveBeenCalled();
    });
});

describe("cancelling a Stack deployment", () => {
    const identity = { type: "session" as const, session: { organizationId: "org-1" } as never };

    beforeEach(() => {
        mocks.stack.mockResolvedValue({ projectId: "project-1", environmentId: "env-1" });
        mocks.stackDeployment.mockResolvedValue({
            id: "run-1",
            apps: [{ deploymentId: "d-web" }, { deploymentId: "d-db" }, { deploymentId: "d-done" }],
        });
    });

    it("cancels its queued Apps first, then those under way, and ends a run not started yet", async () => {
        mocks.applied.mockResolvedValue([
            { id: "d-db", appId: "db", status: "DEPLOYING" },
            { id: "d-web", appId: "web", status: "PENDING" },
        ]);
        mocks.request.mockImplementation(async ({ where }: { where: { id: string } }) => ({
            status: where.id === "d-web" ? "PENDING" : "DEPLOYING",
        }));

        await expect(deploymentCancelService.cancelStack(identity, "stack-1", "Alex")).resolves.toBe("run-1");

        expect(mocks.createApps).toHaveBeenCalledWith(identity, "project-1");
        expect(mocks.keyScope).toHaveBeenCalledWith(identity, "DEPLOY", {
            projectId: "project-1",
            environmentId: "env-1",
        });
        expect(mocks.applied).toHaveBeenCalledWith(
            expect.objectContaining({
                where: {
                    id: { in: ["d-web", "d-db", "d-done"] },
                    status: { in: ["PENDING", "BUILDING", "DEPLOYING"] },
                },
            }),
        );
        expect(mocks.markCancelled.mock.calls.map(([appId]) => appId)).toEqual(["web", "db"]);
        expect(mocks.stackDeploymentUpdate).toHaveBeenCalledWith({
            where: { id: "run-1", status: "PENDING" },
            data: { status: "CANCELLED", errorMessage: "Cancelled by Alex.", finishedAt: expect.any(Date) },
        });
        // Services that never started read as cancelled, not failed, and before any member is cancelled.
        expect(mocks.stackMembersUpdate).toHaveBeenCalledWith({
            where: { stackDeploymentId: "run-1", status: "PENDING" },
            data: { status: "CANCELLED", errorMessage: "Cancelled by Alex.", finishedAt: expect.any(Date) },
        });
        expect(mocks.stackMembersUpdate.mock.invocationCallOrder[0]).toBeLessThan(
            mocks.markCancelled.mock.invocationCallOrder[0],
        );
        expect(mocks.changes).toHaveBeenCalledWith({ topic: "stack", id: "stack-1" });
    });

    it("counts an App that finished meanwhile as done, and says why another could not be cancelled", async () => {
        mocks.applied.mockResolvedValue([
            { id: "d-web", appId: "web", status: "PENDING" },
            { id: "d-db", appId: "db", status: "DEPLOYING" },
        ]);
        // web reached the end of its rollout between the listing and its cancellation.
        mocks.request.mockImplementation(async ({ where }: { where: { id: string } }) => ({
            status: where.id === "d-web" ? "APPLIED" : "DEPLOYING",
        }));

        await expect(deploymentCancelService.cancelStack(identity, "stack-1", "Alex")).resolves.toBe("run-1");
        expect(mocks.markCancelled.mock.calls.map(([appId]) => appId)).toEqual(["db"]);

        mocks.markCancelled.mockClear();
        rolledOut("d-db");
        mocks.buildAndDeploy.mockRejectedValueOnce(new Error("Agent offline"));
        await expect(deploymentCancelService.cancelStack(identity, "stack-1", "Alex")).rejects.toThrow(
            "The Deployment could not be cancelled and rolls out on: Agent offline",
        );
        expect(mocks.stackDeploymentUpdate).toHaveBeenCalled();
    });

    it("refuses a Stack of another Organization, or one with nothing deploying", async () => {
        mocks.stack.mockResolvedValueOnce(null);
        await expect(deploymentCancelService.cancelStack(identity, "stack-1", "Alex")).rejects.toThrow(
            "The requested resource was not found.",
        );
        mocks.stackDeployment.mockResolvedValueOnce(null);
        await expect(deploymentCancelService.cancelStack(identity, "stack-1", "Alex")).rejects.toThrow(
            "Nothing is deploying in this Stack.",
        );
        expect(mocks.markCancelled).not.toHaveBeenCalled();
    });
});

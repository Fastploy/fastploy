/** The App the restore and upgrade check finds held, or null. */
const restore = vi.hoisted(() => vi.fn());
const upgrading = vi.hoisted(() => vi.fn());
const moving = vi.hoisted(() => vi.fn());
const pending = vi.hoisted(() => vi.fn());
const requests = vi.hoisted(() => ({ findUnique: vi.fn(), findFirst: vi.fn(), update: vi.fn(), updateMany: vi.fn() }));
const stackApps = vi.hoisted(() => ({ findFirst: vi.fn() }));
vi.mock("../adapters/db.client", () => ({
    default: {
        client: {
            app: { findFirst: restore },
            postgresUpgrade: { findUnique: upgrading },
            appVolume: { findFirst: moving },
            appDeployment: { findMany: pending, ...requests },
            stackDeploymentApp: stackApps,
        },
    },
}));
vi.mock("../utils/crypto.utils", () => ({
    CryptoUtils: { decrypt: (value: string) => value, encrypt: (value: string) => value },
}));
vi.mock("@/shared/model/app-extended.model", () => ({ AppExecutionZodModel: { parse: (value: unknown) => value } }));
const notifications = vi.hoisted(() => ({ deploymentFinished: vi.fn() }));
vi.mock("../platform/notification.service", () => ({ default: notifications }));
const github = vi.hoisted(() => ({ reportAppDeployment: vi.fn() }));
vi.mock("../connections/github-deployment.service", () => ({ default: github }));
const alerts = vi.hoisted(() => ({ openForApp: vi.fn(), resolveForApp: vi.fn() }));
vi.mock("../alerts/alert.service", () => ({ default: alerts }));
const environments = vi.hoisted(() => ({ markDeployed: vi.fn() }));
vi.mock("../projects/environment.service", () => ({ default: environments }));

import {
    DeploymentFailedException,
    DeploymentRetryingError,
    ServiceException,
} from "@/shared/model/service.exception.model";
import { liveChangeSignal } from "../signals/live-change.signal";
import { AppDeploymentService, decodeAppDeploymentSnapshot } from "./app-deployment.service";

describe("App lifecycle lock", () => {
    beforeEach(() => restore.mockReset().mockResolvedValue(null));

    it("allows nested App mutations without releasing ownership to another request", async () => {
        const first = new AppDeploymentService();
        const second = new AppDeploymentService();
        const entered = Promise.withResolvers<void>();
        const release = Promise.withResolvers<void>();
        const events: string[] = [];
        const running = first.withAppLock("app-a", async () => {
            await first.withMutableApp("app-a", async () => events.push("nested"));
            entered.resolve();
            await release.promise;
            events.push("finished");
        });
        await entered.promise;
        const waiting = second.withAppLock("app-a", async () => events.push("next"));
        expect(events).toEqual(["nested"]);
        release.resolve();
        await Promise.all([running, waiting]);
        expect(events).toEqual(["nested", "finished", "next"]);
    });

    it("checks restore state after acquiring ownership, closing the admission race", async () => {
        const service = new AppDeploymentService();
        const entered = Promise.withResolvers<void>();
        const release = Promise.withResolvers<void>();
        const reservation = service.withAppLock("app-a", async () => {
            entered.resolve();
            await release.promise;
            restore.mockResolvedValue({ id: "app-a" });
        });
        await entered.promise;
        const operation = vi.fn();
        const mutation = service.withMutableApp("app-a", operation);
        release.resolve();
        await reservation;
        await expect(mutation).rejects.toThrow("active Restore");
        expect(operation).not.toHaveBeenCalled();
    });

    it("refuses a change while a PostgreSQL upgrade holds the database", async () => {
        restore.mockResolvedValue({ id: "app-a" });
        upgrading.mockResolvedValueOnce({ id: "upgrade-1" });
        const operation = vi.fn();
        await expect(new AppDeploymentService().withMutableApp("app-a", operation)).rejects.toThrow(
            "This database is being upgraded.",
        );
        expect(operation).not.toHaveBeenCalled();
    });

    it("refuses a change while a Volume the App keeps or attaches moves to another Server", async () => {
        restore.mockResolvedValueOnce({ id: "app-a" });
        moving.mockResolvedValueOnce({ id: "volume-a" });
        const operation = vi.fn();
        await expect(new AppDeploymentService().withMutableApp("app-a", operation)).rejects.toThrow(
            "A Volume of this App is moving to another Server",
        );
        expect(moving).toHaveBeenCalledWith({
            where: {
                movingSince: { not: null },
                OR: [{ appId: "app-a" }, { sharedVolumes: { some: { appId: "app-a" } } }],
            },
            select: { id: true },
        });
        expect(operation).not.toHaveBeenCalled();
    });

    it("releases locks on failure and sorts multi-App acquisition consistently", async () => {
        const service = new AppDeploymentService();
        await expect(
            service.withAppLocks(["b", "a", "b"], async () => {
                throw new Error("failed");
            }),
        ).rejects.toThrow("failed");
        const operations = await Promise.all([
            service.withAppLocks(["b", "a"], async () => "first"),
            service.withAppLocks(["a", "b"], async () => "second"),
        ]);
        expect(operations).toEqual(["first", "second"]);
    });
});

describe("App lock deadline", () => {
    afterEach(() => vi.useRealTimers());

    it("frees the App when a holder never finishes, and tells that holder", async () => {
        vi.useFakeTimers();
        const service = new AppDeploymentService();
        const hung = service.withAppLock("app-a", () => new Promise<never>(() => undefined));
        const hungResult = hung.catch((error: Error) => error.message);
        const next = service.withAppLock("app-a", async () => "next");

        await vi.advanceTimersByTimeAsync(10 * 60_000);

        expect(await hungResult).toBe("This did not finish within 10 minutes. Try again.");
        expect(await next).toBe("next");
    });
});

describe("Deployment recovery selection", () => {
    it("excludes running builds from periodic recovery while retaining them for startup", async () => {
        pending.mockResolvedValue([]);
        const service = new AppDeploymentService();
        await service.getPendingForCompute("compute-1", false);
        expect(pending).toHaveBeenLastCalledWith(
            expect.objectContaining({
                where: {
                    status: { in: ["PENDING"] },
                    imageCopyStartedAt: null,
                    app: { environment: { computeId: "compute-1" } },
                },
            }),
        );
        await service.getPendingForCompute("compute-1");
        expect(pending).toHaveBeenLastCalledWith(
            expect.objectContaining({
                where: {
                    status: { in: ["PENDING", "BUILDING"] },
                    imageCopyStartedAt: null,
                    app: { environment: { computeId: "compute-1" } },
                },
            }),
        );
    });
});

const unstarted = (id: string) => ({ id, status: { in: ["PENDING", "BUILDING"] } });

describe("Deployment execution", () => {
    beforeEach(() => {
        restore.mockResolvedValue(null);
        const request = { id: "deploy-1", appId: "app-a", status: "BUILDING", encryptedApp: '{"id":"app-a"}' };
        requests.findUnique.mockResolvedValue(request);
        requests.findFirst.mockResolvedValue(request);
        requests.update.mockReset().mockResolvedValue(request);
        requests.updateMany.mockReset().mockResolvedValue({ count: 1 });
        alerts.openForApp.mockClear();
        alerts.resolveForApp.mockClear();
        notifications.deploymentFinished.mockClear();
        github.reportAppDeployment.mockClear();
    });

    it("closes a deployment that cannot succeed, and keeps one with a transient error open for recovery", async () => {
        const service = new AppDeploymentService();

        await expect(
            service.run("app-a", "deploy-1", async () => {
                throw new DeploymentFailedException("This deployment's build failed.", "BUILD");
            }),
        ).rejects.toThrow("build failed");
        expect(requests.updateMany).toHaveBeenLastCalledWith({
            where: unstarted("deploy-1"),
            data: { errorMessage: "This deployment's build failed.", status: "ERROR", failedStage: "BUILD" },
        });

        // The worker runs it again: its callers learn so from the error it throws.
        await expect(
            service.run("app-a", "deploy-1", async () => {
                throw new ServiceException("Compute Agent is offline.");
            }),
        ).rejects.toBeInstanceOf(DeploymentRetryingError);
        expect(requests.updateMany).toHaveBeenLastCalledWith({
            where: unstarted("deploy-1"),
            data: { errorMessage: "Compute Agent is offline.", failingSince: expect.any(Date) },
        });
        // Only the Deployment that cannot succeed opens an Alert and tells people; the open one may still recover.
        expect(alerts.openForApp).toHaveBeenCalledExactlyOnceWith(
            "app-a",
            "DEPLOYMENT_FAILED",
            "This deployment's build failed.",
            "deployments",
        );
        expect(notifications.deploymentFinished).toHaveBeenCalledExactlyOnceWith(
            expect.objectContaining({ succeeded: false, detail: "This deployment's build failed." }),
        );
        expect(github.reportAppDeployment).toHaveBeenCalledExactlyOnceWith("deploy-1");
    });

    it("tries an error that may pass again for 10 minutes, then fails the deployment", async () => {
        const offline = async () => {
            throw new ServiceException("Compute Agent is offline.");
        };
        const service = new AppDeploymentService();
        const request = await requests.findUnique();
        const failingSince = new Date(Date.now() - 9 * 60_000);
        requests.findUnique.mockResolvedValue({ ...request, failingSince });

        await expect(service.run("app-a", "deploy-1", offline)).rejects.toMatchObject({
            name: "DeploymentRetryingError",
            deploymentId: "deploy-1",
        });
        expect(requests.updateMany).toHaveBeenLastCalledWith({
            where: unstarted("deploy-1"),
            data: { errorMessage: "Compute Agent is offline.", failingSince },
        });
        expect(alerts.openForApp).not.toHaveBeenCalled();

        requests.findUnique.mockResolvedValue({ ...request, failingSince: new Date(Date.now() - 10 * 60_000) });
        await expect(service.run("app-a", "deploy-1", offline)).rejects.toThrow("offline");
        const errorMessage = "Fastploy tried again for 10 minutes and gave up: Compute Agent is offline.";
        expect(requests.updateMany).toHaveBeenLastCalledWith({
            where: unstarted("deploy-1"),
            data: { errorMessage, status: "ERROR", failedStage: "CONFIG" },
        });
        expect(alerts.openForApp).toHaveBeenCalledExactlyOnceWith(
            "app-a",
            "DEPLOYMENT_FAILED",
            errorMessage,
            "deployments",
        );

        await service.run("app-a", "deploy-1", async () => "DEPLOYING");
        expect(requests.updateMany).toHaveBeenLastCalledWith({
            where: unstarted("deploy-1"),
            data: { status: "DEPLOYING", errorMessage: null, failingSince: null },
        });
    });

    it("leaves an applied deployment DEPLOYING until its rollout ends, and never runs it twice", async () => {
        const request = { id: "deploy-2", appId: "app-a", status: "PENDING", sequence: BigInt(7), encryptedApp: "{}" };
        requests.findUnique.mockResolvedValue(request);
        requests.findFirst.mockResolvedValue(request);
        const service = new AppDeploymentService();

        await service.run("app-a", "deploy-2", async () => "DEPLOYING");

        expect(requests.updateMany).toHaveBeenCalledWith({
            where: unstarted("deploy-2"),
            data: { status: "DEPLOYING", errorMessage: null, failingSince: null },
        });
        // GitHub hears it started once the status is saved.
        expect(github.reportAppDeployment).toHaveBeenCalledExactlyOnceWith("deploy-2");
        expect(alerts.resolveForApp).not.toHaveBeenCalled();
        requests.findUnique.mockResolvedValue({ ...request, status: "DEPLOYING" });
        const operation = vi.fn();
        await service.run("app-a", "deploy-2", operation);
        expect(operation).not.toHaveBeenCalled();
    });

    it("leaves a request cancelled during its run cancelled, telling no one it failed or started", async () => {
        const service = new AppDeploymentService();
        requests.updateMany.mockResolvedValue({ count: 0 });

        await service.run("app-a", "deploy-1", async () => "DEPLOYING");
        await expect(
            service.run("app-a", "deploy-1", async () => {
                throw new DeploymentFailedException("The build stopped.", "BUILD");
            }),
        ).rejects.toThrow("The build stopped.");

        expect(requests.update).not.toHaveBeenCalled();
        expect(github.reportAppDeployment).not.toHaveBeenCalled();
        expect(alerts.openForApp).not.toHaveBeenCalled();
        expect(notifications.deploymentFinished).not.toHaveBeenCalled();
        // A cancelled request never runs again.
        requests.findUnique.mockResolvedValue({ id: "deploy-1", appId: "app-a", status: "CANCELLED" });
        const operation = vi.fn();
        await service.run("app-a", "deploy-1", operation);
        expect(operation).not.toHaveBeenCalled();
    });

    it("cancels a request only from the statuses given, and reopens a rollout it could not cancel", async () => {
        const service = new AppDeploymentService();
        expect(await service.markCancelled("app-a", "deploy-1", "Alex", ["DEPLOYING"])).toBe(true);
        expect(requests.updateMany).toHaveBeenLastCalledWith({
            where: { id: "deploy-1", appId: "app-a", status: { in: ["DEPLOYING"] } },
            data: { status: "CANCELLED", cancelledBy: "Alex", errorMessage: null, failingSince: null },
        });
        requests.updateMany.mockResolvedValue({ count: 0 });
        expect(await service.markCancelled("app-a", "deploy-1", "Alex", ["PENDING"])).toBe(false);

        await service.reopenCancelledRollout("app-a", "deploy-1");
        expect(requests.updateMany).toHaveBeenLastCalledWith({
            where: { id: "deploy-1", appId: "app-a", status: "CANCELLED" },
            data: { status: "DEPLOYING", cancelledBy: null },
        });
    });

    it("tells pages showing the App each time one of its Deployments changes status, and not when none did", async () => {
        const service = new AppDeploymentService();
        vi.mocked(liveChangeSignal.publish).mockClear();
        requests.updateMany.mockReset().mockResolvedValue({ count: 1 });
        await service.finishRollout("app-a", "deploy-4");
        requests.updateMany.mockResolvedValue({ count: 0 });
        await service.finishRollout("app-a", "deploy-5");
        expect(await service.markCancelled("app-a", "deploy-6", "me@example.com", ["PENDING"])).toBe(false);
        expect(vi.mocked(liveChangeSignal.publish).mock.calls).toEqual([[{ topic: "app", id: "app-a" }]]);
    });

    it("ends a rollout once: applied with the Alert resolved, or failed with its reason in an Alert", async () => {
        const service = new AppDeploymentService();
        requests.updateMany.mockReset().mockResolvedValue({ count: 1 });

        expect(await service.finishRollout("app-a", "deploy-4")).toBe(true);
        expect(requests.updateMany).toHaveBeenLastCalledWith({
            where: { id: "deploy-4", appId: "app-a", status: "DEPLOYING" },
            data: { status: "APPLIED", errorMessage: null, failedStage: null },
        });
        expect(alerts.resolveForApp).toHaveBeenCalledWith("app-a", "DEPLOYMENT_FAILED");
        expect(environments.markDeployed).toHaveBeenCalledExactlyOnceWith("app-a");

        const reason = "The image nginx:nope does not exist. Check its name and tag.";
        expect(await service.finishRollout("app-a", "deploy-5", reason, "IMAGE")).toBe(true);
        expect(requests.updateMany).toHaveBeenLastCalledWith({
            where: { id: "deploy-5", appId: "app-a", status: "DEPLOYING" },
            data: { status: "ERROR", errorMessage: reason, failedStage: "IMAGE" },
        });
        expect(alerts.openForApp).toHaveBeenCalledExactlyOnceWith("app-a", "DEPLOYMENT_FAILED", reason, "deployments");
        // A failed rollout may have run the App or placed its Volumes: the Environment decides whether it holds data.
        expect(environments.markDeployed).toHaveBeenCalledTimes(2);
        expect(notifications.deploymentFinished.mock.calls).toEqual([
            [{ appId: "app-a", deploymentId: "deploy-4", succeeded: true, detail: undefined }],
            [{ appId: "app-a", deploymentId: "deploy-5", succeeded: false, detail: reason }],
        ]);
        expect(github.reportAppDeployment.mock.calls).toEqual([["deploy-4"], ["deploy-5"]]);

        // A rollout a newer request replaced has ended already, and says nothing more.
        requests.updateMany.mockResolvedValue({ count: 0 });
        expect(await service.finishRollout("app-a", "deploy-6", reason)).toBe(false);
        expect(alerts.openForApp).toHaveBeenCalledTimes(1);
        expect(github.reportAppDeployment).toHaveBeenCalledTimes(2);
        await service.supersedeRollout("app-a", "deploy-6");
        expect(requests.updateMany).toHaveBeenLastCalledWith({
            where: { id: "deploy-6", appId: "app-a", status: "DEPLOYING" },
            data: { status: "SUPERSEDED", errorMessage: null },
        });
    });

    it("opens a Deployment Alert with the reason when its build fails, once", async () => {
        const service = new AppDeploymentService();
        requests.updateMany.mockReset().mockResolvedValueOnce({ count: 1 }).mockResolvedValueOnce({ count: 0 });
        const reason = "The build failed: exit code 1. Its log shows the error.";

        await service.failBuild("app-a", "deploy-3", "build-3", reason);
        await service.failBuild("app-a", "deploy-3", "build-3", reason);

        expect(requests.updateMany).toHaveBeenCalledWith({
            where: { id: "deploy-3", appId: "app-a", buildJobName: "build-3", status: { in: ["PENDING", "BUILDING"] } },
            data: { status: "ERROR", errorMessage: reason, failedStage: "BUILD" },
        });
        expect(alerts.openForApp).toHaveBeenCalledExactlyOnceWith("app-a", "DEPLOYMENT_FAILED", reason, "deployments");
        expect(notifications.deploymentFinished).toHaveBeenCalledExactlyOnceWith({
            appId: "app-a",
            deploymentId: "deploy-3",
            succeeded: false,
            detail: reason,
        });
        expect(github.reportAppDeployment).toHaveBeenCalledExactlyOnceWith("deploy-3");
    });
});

const ROLLBACK = { trigger: "rollback", triggeredBy: "Alex" } as const;

describe("Zeeli Vault versions", () => {
    beforeEach(() => restore.mockResolvedValue(null));

    it("rolls back with the Vault version the earlier Deployment delivered", async () => {
        const previous = {
            id: "old",
            appId: "app-a",
            forceBuild: false,
            encryptedApp: '{"id":"app-a","sourceType":"CONTAINER","containerImageSource":"ghcr.io/acme/web:old"}',
            gitCommitHash: "abc",
            gitCommitMessage: "Fix",
            vaultVersion: 7,
            vaultEnvironmentId: "vault-env",
        };
        const tx = {
            $executeRaw: vi.fn(),
            app: { findFirst: restore },
            appVolume: { findFirst: moving },
            appDeployment: {
                findFirst: vi.fn().mockResolvedValue(previous),
                findUnique: vi.fn().mockResolvedValue(null),
                create: vi.fn().mockResolvedValue({ id: "new", sequence: BigInt(9) }),
                update: vi.fn().mockResolvedValue({ id: "new" }),
                updateMany: vi.fn(),
            },
        };

        const retry = { trigger: "redeploy", triggeredBy: "Alex" } as const;
        await new AppDeploymentService().reserveRetryInTransaction(tx as never, "app-a", "old", "new", retry);

        // The image it ran is recorded again, so the history names it, with what started it.
        expect(tx.appDeployment.create).toHaveBeenCalledWith({
            data: {
                id: "new",
                appId: "app-a",
                forceBuild: false,
                image: "ghcr.io/acme/web:old",
                encryptedApp: previous.encryptedApp,
                trigger: "redeploy",
                triggeredBy: "Alex",
            },
        });
        // The new request replaces any still open, a rollout under way included.
        expect(tx.appDeployment.updateMany).toHaveBeenCalledWith({
            where: {
                appId: "app-a",
                sequence: { lt: BigInt(9) },
                status: { in: ["PENDING", "BUILDING", "DEPLOYING"] },
            },
            data: { status: "SUPERSEDED", errorMessage: null },
        });
        expect(tx.appDeployment.update).toHaveBeenCalledWith({
            where: { id: "new" },
            data: { gitCommitHash: "abc", gitCommitMessage: "Fix", vaultVersion: 7, vaultEnvironmentId: "vault-env" },
        });
        // A rollback says so in its trigger.
        await new AppDeploymentService().reserveRetryInTransaction(tx as never, "app-a", "old", "back", ROLLBACK);
        expect(tx.appDeployment.create.mock.lastCall?.[0].data).toMatchObject({ id: "back", trigger: "rollback" });
        expect(tx.appDeployment.update).toHaveBeenLastCalledWith({
            where: { id: "back" },
            data: expect.objectContaining({ gitCommitHash: "abc" }),
        });
    });

    it("rolls a built App back to the image its build made, never building because the original was forced to", async () => {
        const previous = {
            id: "old",
            appId: "app-a",
            // A push to the branch always builds.
            forceBuild: true,
            buildJobName: "build-old",
            buildDigest: "sha256:old",
            encryptedApp: '{"id":"app-a","sourceType":"GITHUB"}',
            gitCommitHash: "abc",
        };
        const tx = {
            $executeRaw: vi.fn(),
            app: { findFirst: restore },
            appVolume: { findFirst: moving },
            appDeployment: {
                findFirst: vi.fn().mockResolvedValue(previous),
                findUnique: vi.fn().mockResolvedValue(null),
                create: vi.fn().mockResolvedValue({ id: "new", sequence: BigInt(9) }),
                update: vi.fn().mockResolvedValue({ id: "new" }),
                updateMany: vi.fn(),
            },
        };
        const service = new AppDeploymentService();

        await service.reserveRetryInTransaction(tx as never, "app-a", "old", "back", ROLLBACK);
        expect(tx.appDeployment.create.mock.lastCall?.[0].data).toMatchObject({ id: "back", forceBuild: false });
        expect(tx.appDeployment.update.mock.lastCall?.[0].data).toMatchObject({
            buildJobName: "build-old",
            buildDigest: "sha256:old",
        });
        // A cancel that puts the previous version back runs its image the same way.
        await service.reserveRetryInTransaction(tx as never, "app-a", "old", "put-back", {
            ...ROLLBACK,
            trigger: "cancel",
        });
        expect(tx.appDeployment.create.mock.lastCall?.[0].data).toMatchObject({ id: "put-back", forceBuild: false });
        expect(tx.appDeployment.update.mock.lastCall?.[0].data).toMatchObject({
            buildJobName: "build-old",
            buildDigest: "sha256:old",
        });

        // A retry is the same request again: forced as it was, and it builds its own image.
        await service.reserveRetryInTransaction(tx as never, "app-a", "old", "retry", { ...ROLLBACK, trigger: "file" });
        expect(tx.appDeployment.create.mock.lastCall?.[0].data).toMatchObject({ id: "retry", forceBuild: true });
        const retried = tx.appDeployment.update.mock.lastCall?.[0].data;
        expect([retried.buildJobName, retried.buildDigest]).toEqual([undefined, undefined]);
    });

    it("lists how listed Deployments ended, their image and what they read from Vault, by Deployment", async () => {
        const vault = { vaultDigest: "digest", vaultVersion: 3, vaultProjectName: "shop" };
        const none = { vaultDigest: null, vaultVersion: null, vaultProjectName: null, vaultEnvironmentName: null };
        pending.mockResolvedValue([
            {
                id: "d1",
                status: "APPLIED",
                errorMessage: null,
                image: null,
                ...vault,
                vaultEnvironmentName: "production",
                trigger: "redeploy",
                triggeredBy: "Alex",
                cancelledBy: null,
            },
            {
                id: "d2",
                status: "ERROR",
                errorMessage: "A Replica stopped with exit code 1.",
                image: "nginx:1",
                ...none,
            },
            {
                id: "d3",
                status: "CANCELLED",
                errorMessage: null,
                image: null,
                ...none,
                vaultDigest: "digest",
                trigger: "unknown",
                cancelledBy: "Ana",
            },
        ]);

        const records = await new AppDeploymentService().getRecords("app-a", ["d1", "d2", "d3"]);

        expect(pending).toHaveBeenLastCalledWith(
            expect.objectContaining({ where: { appId: "app-a", id: { in: ["d1", "d2", "d3"] } } }),
        );
        expect(records.get("d1")).toEqual({
            status: "APPLIED",
            errorMessage: null,
            image: undefined,
            vault: { version: 3, projectName: "shop", environmentName: "production" },
            trigger: "redeploy",
            triggeredBy: "Alex",
        });
        expect(records.get("d2")).toEqual({
            status: "ERROR",
            errorMessage: "A Replica stopped with exit code 1.",
            image: "nginx:1",
            vault: undefined,
        });
        expect(records.get("d3")?.vault).toEqual({ version: 0, projectName: "", environmentName: "" });
        // Who cancelled it; a trigger Fastploy does not know reads as none.
        expect(records.get("d3")).toMatchObject({ cancelledBy: "Ana", trigger: undefined });
    });
});

describe("Deployment history sources", () => {
    it("lists the App's 20 newest requests whatever their status, with the build each ran", async () => {
        pending.mockResolvedValue([]);
        await new AppDeploymentService().getRecentRequests("app-a");
        expect(pending).toHaveBeenLastCalledWith({
            where: { appId: "app-a" },
            orderBy: { sequence: "desc" },
            take: 20,
            select: {
                id: true,
                status: true,
                createdAt: true,
                gitCommitHash: true,
                gitCommitMessage: true,
                buildJobName: true,
                imageReusedAt: true,
                imageCopyStartedAt: true,
                imageStorageBusySince: true,
            },
        });
        expect(requests.findFirst).not.toHaveBeenCalled();
    });

    it("adds the request asked for, of this App only, when it is not among the recent ones", async () => {
        const recent = { id: "recent", status: "PENDING" };
        const old = { id: "old", status: "APPLIED" };
        pending.mockResolvedValue([recent]);
        requests.findFirst.mockResolvedValueOnce(old);
        const service = new AppDeploymentService();

        await expect(service.getRecentRequests("app-a", "old")).resolves.toEqual([recent, old]);
        expect(requests.findFirst).toHaveBeenLastCalledWith(
            expect.objectContaining({ where: { id: "old", appId: "app-a" } }),
        );

        requests.findFirst.mockResolvedValueOnce(recent);
        await expect(service.getRecentRequests("app-a", "recent")).resolves.toEqual([recent]);
        requests.findFirst.mockResolvedValueOnce(null);
        await expect(service.getRecentRequests("app-a", "missing")).resolves.toEqual([recent]);
    });

    it("reads the running Deployment's commit, and nothing for an image App's", async () => {
        const service = new AppDeploymentService();
        requests.findFirst.mockResolvedValueOnce({ gitCommitHash: "c".repeat(40), gitCommitMessage: null });
        await expect(service.getRunningRevision("app-a")).resolves.toEqual({
            gitCommitHash: "c".repeat(40),
            gitCommitMessage: "",
        });
        expect(requests.findFirst).toHaveBeenLastCalledWith(
            expect.objectContaining({ where: { appId: "app-a", status: "APPLIED" }, orderBy: { sequence: "desc" } }),
        );
        requests.findFirst.mockResolvedValueOnce({ gitCommitHash: null, gitCommitMessage: null });
        await expect(service.getRunningRevision("app-a")).resolves.toBeUndefined();
    });

    it("links a fastploy.yaml App's Deployment to its service's block at the commit that applied it", async () => {
        const createdAt = new Date("2026-10-13T10:00:00Z");
        requests.findFirst.mockResolvedValue({ createdAt });
        const applied = {
            stackMember: { serviceName: "web" },
            stackDeployment: {
                release: {
                    encryptedSourceYaml:
                        "services:\n  db:\n    database: postgres\n  web:\n    port: 3000\n    replicas: 2\n",
                    sourceCommitSha: "a".repeat(40),
                },
                stack: {
                    githubRepositoryOwner: "acme",
                    githubRepositoryName: "shop",
                    sourcePath: "deploy/fastploy.yaml",
                },
            },
        };
        stackApps.findFirst.mockResolvedValue(applied);
        const service = new AppDeploymentService();

        expect(await service.getFileSource("app-a", "deploy-1")).toEqual({
            service: "web",
            path: "deploy/fastploy.yaml",
            commit: "a".repeat(40),
            url: `https://github.com/acme/shop/blob/${"a".repeat(40)}/deploy/fastploy.yaml#L4`,
            keys: ["port", "replicas"],
        });
        // The newest Stack deployment of a fastploy.yaml that applied before this Deployment started.
        expect(stackApps.findFirst).toHaveBeenCalledWith(
            expect.objectContaining({
                where: {
                    appId: "app-a",
                    createdAt: { lte: createdAt },
                    stackDeployment: { stack: { configurationMode: "FILE" } },
                },
                orderBy: { createdAt: "desc" },
            }),
        );

        // Without a commit or a repository there is nothing to link; a service the file lost has no keys.
        stackApps.findFirst.mockResolvedValue({
            stackMember: { serviceName: "api" },
            stackDeployment: {
                release: { ...applied.stackDeployment.release, sourceCommitSha: null },
                stack: { githubRepositoryOwner: null, githubRepositoryName: null, sourcePath: null },
            },
        });
        expect(await service.getFileSource("app-a", "deploy-1")).toEqual({
            service: "api",
            path: "fastploy.yaml",
            commit: undefined,
            url: undefined,
            keys: [],
        });

        stackApps.findFirst.mockResolvedValue(null);
        expect(await service.getFileSource("app-a", "deploy-1")).toBeUndefined();
        requests.findFirst.mockResolvedValue(null);
        expect(await service.getFileSource("app-a", "missing")).toBeUndefined();
    });
});

describe("decodeAppDeploymentSnapshot", () => {
    it("reads a snapshot written before the rename under the current names, and keeps current ones", () => {
        const before = JSON.stringify({
            id: "app-a",
            routes: [{ hostname: "shop.example.com" }],
            appPortExposures: [{ publicPort: 30881 }],
            publicHostname: "db.acme.fastploy.app",
            createdAt: { $date: "2026-12-01T00:00:00.000Z" },
        });
        expect(decodeAppDeploymentSnapshot(before)).toEqual({
            id: "app-a",
            domains: [{ hostname: "shop.example.com" }],
            publicPorts: [{ publicPort: 30881 }],
            publicDomain: "db.acme.fastploy.app",
            createdAt: new Date("2026-12-01T00:00:00.000Z"),
        });
        const current = JSON.stringify({ id: "app-a", domains: [], publicPorts: [], publicDomain: null });
        expect(decodeAppDeploymentSnapshot(current)).toEqual(JSON.parse(current));
    });

    it.each([
        [
            { containerCommand: "node server.js", containerEntrypointJson: null, containerArgs: null },
            { entrypoint: "node server.js", startCommand: null },
        ],
        [
            { containerCommand: "redis-server", containerArgs: '["--requirepass","a b"]' },
            { entrypoint: "redis-server", startCommand: '--requirepass "a b"' },
        ],
        [
            { containerEntrypointJson: '["sh","-c","a && b"]', containerArgs: '["x"]' },
            { entrypoint: 'sh -c "a && b"', startCommand: "x" },
        ],
        [
            { containerEntrypointJson: "[]", containerArgs: '["/app"]' },
            { entrypoint: "/app", startCommand: "" },
        ],
        [{ containerArgs: '["-c","wal_level=replica"]' }, { entrypoint: null, startCommand: "-c wal_level=replica" }],
        [
            { containerEntrypointJson: "", containerArgs: "not json" },
            { entrypoint: null, startCommand: null },
        ],
        [
            { containerCommand: " ", containerArgs: null },
            { entrypoint: null, startCommand: null },
        ],
    ])(
        "runs a snapshot's entrypoint, command and arguments as an entrypoint and a start command: %j",
        (old, commands) => {
            const snapshot = decodeAppDeploymentSnapshot(JSON.stringify({ id: "app-a", ...old }));
            expect(snapshot).toMatchObject(commands);
            expect(snapshot).not.toHaveProperty("containerArgs");
            expect(snapshot).not.toHaveProperty("containerCommand");
        },
    );

    it("refuses a Deployment whose snapshot was forgotten", () => {
        expect(() => decodeAppDeploymentSnapshot(null)).toThrow("That Deployment is too old to run again");
    });
});

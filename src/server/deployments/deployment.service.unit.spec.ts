vi.mock("@/server/builds/build.service", () => ({ default: { getBuildsForApp: vi.fn() } }));
vi.mock("@/server/deployments/deployment-logs.service", () => ({ dlog: vi.fn() }));
vi.mock("@/server/adapters/db.client", () => ({
    default: { client: { app: { findUnique: vi.fn(), update: vi.fn() }, rollout: { findMany: vi.fn() } } },
}));
vi.mock("@/server/signals/rollout.signal", () => ({ rolloutSignal: { publish: vi.fn() } }));
vi.mock("@/server/runtime/rollout.service", () => ({
    default: { open: vi.fn(), runningRollouts: vi.fn(), stopAll: vi.fn(), waitForEnd: vi.fn() },
}));
vi.mock("@/server/runtime/workload-desired.service", () => ({ default: { specOf: vi.fn() } }));
vi.mock("@/server/domains/app-domain.service", () => ({
    default: { appStopped: vi.fn(), appStarting: vi.fn(), syncWaitingForApp: vi.fn() },
}));
vi.mock("@/server/runtime/cron-job-placement.service", () => ({ default: { reconcileForApp: vi.fn() } }));
vi.mock("./app-deployment.service", () => ({
    default: {
        cancelPending: vi.fn(async (_id: string, operation: () => Promise<unknown>) => operation()),
        withMutableApp: vi.fn(async (_id: string, operation: () => Promise<unknown>) => operation()),
        getRecentRequests: vi.fn(async () => []),
        getRecords: vi.fn(async () => new Map()),
        reopenRollout: vi.fn(),
    },
}));

import { createTestApp } from "@/__tests__/app-test.utils";
import dataAccess from "../adapters/db.client";
import buildService from "../builds/build.service";
import appDomainService from "../domains/app-domain.service";
import rolloutService from "../runtime/rollout.service";
import { appRuntimeSpec } from "../runtime/runtime-spec.utils";
import workloadDesiredService from "../runtime/workload-desired.service";
import { rolloutSignal } from "../signals/rollout.signal";
import appDeploymentService from "./app-deployment.service";
import deploymentService from "./deployment.service";

const IMAGE = `ghcr.io/acme/web@sha256:${"a".repeat(64)}`;
const request = (id: string, status: string, createdAt: string) => ({
    id,
    status,
    createdAt: new Date(createdAt),
    gitCommitHash: null,
    gitCommitMessage: null,
    buildJobName: null as string | null,
    imageReusedAt: null as Date | null,
    imageCopyStartedAt: null as Date | null,
    imageStorageBusySince: null as Date | null,
});

describe("deployment.service", () => {
    beforeEach(() => {
        vi.clearAllMocks();
        vi.mocked(buildService.getBuildsForApp).mockResolvedValue([]);
        vi.mocked(dataAccess.client.app.findUnique).mockResolvedValue({
            desiredState: "RUNNING",
            sourceType: "GIT",
        } as never);
        vi.mocked(dataAccess.client.rollout.findMany).mockResolvedValue([]);
        vi.mocked(rolloutService.runningRollouts).mockResolvedValue(new Map());
    });

    it("returns only the deployment history entry matching the deployment id", async () => {
        const history = vi.spyOn(deploymentService, "getDeploymentHistory").mockResolvedValue([
            { deploymentId: "deploy-1", createdAt: new Date("2024-01-01T00:00:00Z"), status: "DEPLOYED" },
            { deploymentId: "deploy-2", createdAt: new Date("2024-01-02T00:00:00Z"), status: "ERROR" },
        ]);
        await expect(deploymentService.getDeploymentHistoryEntryById("app-1", "deploy-2")).resolves.toEqual(
            expect.objectContaining({ deploymentId: "deploy-2" }),
        );
        // The history lists that Deployment even when it is older than the recent requests.
        expect(history).toHaveBeenCalledWith("app-1", "deploy-2");
        history.mockRestore();
    });

    it("reads the Deployment the App runs as deployed and the ones it replaced as shut down", async () => {
        vi.mocked(appDeploymentService.getRecentRequests).mockResolvedValue([
            request("d3", "DEPLOYING", "2026-12-03T00:00:00Z"),
            request("d2", "APPLIED", "2026-12-02T00:00:00Z"),
            request("d1", "APPLIED", "2026-12-01T00:00:00Z"),
            request("d0", "CANCELLED", "2026-11-30T00:00:00Z"),
        ]);
        vi.mocked(dataAccess.client.rollout.findMany).mockResolvedValue([
            { id: "r3", deploymentId: "d3", startedAt: new Date("2026-12-03T00:01:00Z") },
            { id: "r2", deploymentId: "d2", startedAt: new Date("2026-12-02T00:01:00Z") },
            { id: "r1", deploymentId: "d1", startedAt: new Date("2026-12-01T00:01:00Z") },
        ] as never);
        vi.mocked(rolloutService.runningRollouts).mockResolvedValue(
            new Map([["app-1", { id: "r2", appId: "app-1", deploymentId: "d2" }]]),
        );
        const history = await deploymentService.getDeploymentHistory("app-1");
        expect(history.map(({ deploymentId, status, rolloutId }) => [deploymentId, status, rolloutId])).toEqual([
            ["d3", "DEPLOYING", "r3"],
            ["d2", "DEPLOYED", "r2"],
            ["d1", "SHUTDOWN", "r1"],
            ["d0", "CANCELLED", undefined],
        ]);
    });

    it("says where a queued Deployment's image copy is, and nothing once it no longer waits for one", async () => {
        const copying = new Date("2026-12-03T00:00:10Z");
        vi.mocked(appDeploymentService.getRecentRequests).mockResolvedValue([
            {
                ...request("d3", "PENDING", "2026-12-04T00:00:00Z"),
                imageCopyStartedAt: copying,
                imageStorageBusySince: copying,
            },
            { ...request("d2", "PENDING", "2026-12-03T00:00:00Z"), imageCopyStartedAt: copying },
            { ...request("d1", "ERROR", "2026-12-02T00:00:00Z"), imageCopyStartedAt: copying },
            request("d0", "PENDING", "2026-12-01T00:00:00Z"),
        ]);
        const history = await deploymentService.getDeploymentHistory("app-1");
        expect(history.map(({ deploymentId, imageCopy }) => [deploymentId, imageCopy])).toEqual([
            ["d3", "WAITING_FOR_STORAGE"],
            ["d2", "COPYING"],
            ["d1", undefined],
            ["d0", undefined],
        ]);
    });

    it("marks only a Deployment recorded as reusing an earlier build's image, never one that merely names a build", async () => {
        vi.mocked(appDeploymentService.getRecentRequests).mockResolvedValue([
            {
                ...request("d3", "APPLIED", "2026-12-03T00:00:00Z"),
                buildJobName: "b000000000001",
                imageReusedAt: new Date("2026-12-03T00:00:05Z"),
            },
            { ...request("d2", "APPLIED", "2026-12-02T00:00:00Z"), buildJobName: "b000000000001" },
            // A rollback names the earlier build before it knows whether that image is still there.
            { ...request("d1", "PENDING", "2026-12-01T00:00:00Z"), buildJobName: "b000000000001" },
        ]);
        const history = await deploymentService.getDeploymentHistory("app-1");
        expect(history.map(({ deploymentId, reusedImage }) => [deploymentId, reusedImage])).toEqual([
            ["d3", true],
            ["d2", false],
            ["d1", false],
        ]);
    });

    it("reads every Deployment of a stopped App as shut down, and lists no Builds for an image App", async () => {
        vi.mocked(dataAccess.client.app.findUnique).mockResolvedValue({
            desiredState: "STOPPED",
            sourceType: "CONTAINER",
        } as never);
        vi.mocked(appDeploymentService.getRecentRequests).mockResolvedValue([
            request("d1", "APPLIED", "2026-12-01T00:00:00Z"),
        ]);
        vi.mocked(rolloutService.runningRollouts).mockResolvedValue(
            new Map([["app-1", { id: "r1", appId: "app-1", deploymentId: "d1" }]]),
        );
        const [entry] = await deploymentService.getDeploymentHistory("app-1");
        expect(entry?.status).toBe("SHUTDOWN");
        expect(buildService.getBuildsForApp).not.toHaveBeenCalled();
    });

    it("keeps a build listed while it runs, with its Deployment's record", async () => {
        vi.mocked(buildService.getBuildsForApp).mockResolvedValue([
            {
                name: "build-1",
                startTime: new Date("2026-12-01T00:00:00Z"),
                status: "RUNNING",
                gitCommit: "abc",
                deploymentId: "d1",
                buildMethod: "RAILPACK",
            },
        ] as never);
        vi.mocked(appDeploymentService.getRecentRequests).mockResolvedValue([
            request("d1", "BUILDING", "2026-12-01T00:00:00Z"),
        ]);
        const history = await deploymentService.getDeploymentHistory("app-1");
        expect(history).toEqual([
            expect.objectContaining({
                deploymentId: "d1",
                status: "BUILDING",
                buildJobName: "build-1",
                gitCommit: "abc",
            }),
        ]);
    });

    it("stops an App by stopping every Replica", async () => {
        const app = createTestApp({ id: "app-1" });
        await deploymentService.stopApp(app);
        // Marked stopped with its Replicas, in one transaction.
        expect(rolloutService.stopAll).toHaveBeenCalledWith("app-1", { appStopped: true });
        // Its domains no longer read Live.
        expect(appDomainService.appStopped).toHaveBeenCalledWith(app);
    });

    it("restarts the Deployment the App runs as a new rollout, its request open until it ends", async () => {
        const app = createTestApp({ id: "app-1", replicas: 3 });
        vi.mocked(rolloutService.runningRollouts).mockResolvedValue(
            new Map([["app-1", { id: "r1", appId: "app-1", deploymentId: "d1" }]]),
        );
        vi.mocked(workloadDesiredService.specOf).mockResolvedValue(appRuntimeSpec(app, IMAGE));
        vi.mocked(rolloutService.open).mockResolvedValue("r2");
        await expect(deploymentService.restartApp(app, false)).resolves.toBe("d1");
        expect(appDeploymentService.reopenRollout).toHaveBeenCalledWith("app-1", "d1");
        expect(rolloutService.open).toHaveBeenCalledWith(
            "d1",
            "app-1",
            expect.objectContaining({ replicas: 3, strategy: "ROLLING" }),
        );
        expect(rolloutSignal.publish).toHaveBeenCalledWith({ appId: "app-1", deploymentId: "d1" });
        expect(rolloutService.waitForEnd).not.toHaveBeenCalled();
    });

    it("starts a stopped App, its domains Starting, waiting for its Replicas, and says why they did not start", async () => {
        const app = createTestApp({ id: "app-1", replicas: 2 });
        vi.mocked(rolloutService.runningRollouts).mockResolvedValue(
            new Map([["app-1", { id: "r1", appId: "app-1", deploymentId: "d1" }]]),
        );
        vi.mocked(workloadDesiredService.specOf).mockResolvedValue(appRuntimeSpec(app, IMAGE));
        vi.mocked(rolloutService.open).mockResolvedValue("r2");
        vi.mocked(rolloutService.waitForEnd).mockResolvedValue({
            status: "ERROR",
            errorMessage: "The container exited.",
        });
        await expect(deploymentService.startApp(app)).rejects.toThrow("The container exited.");
        expect(dataAccess.client.app.update).toHaveBeenCalledWith({
            where: { id: "app-1" },
            data: { desiredState: "RUNNING", stoppedAt: null },
        });
        expect(rolloutService.open).toHaveBeenCalledWith("d1", "app-1", expect.objectContaining({ replicas: 2 }));
        expect(rolloutService.waitForEnd).toHaveBeenCalledWith("r2", expect.any(Number));
        expect(appDomainService.appStarting).toHaveBeenCalledWith(app);
        expect(vi.mocked(appDomainService.appStarting).mock.invocationCallOrder[0]).toBeGreaterThan(
            vi.mocked(rolloutService.open).mock.invocationCallOrder[0] ?? Infinity,
        );
        // The failed Start's domains read what fits at once, not Starting until the next check.
        expect(appDomainService.syncWaitingForApp).toHaveBeenCalledWith("app-1");
    });

    it("starts an autoscaled App at its minimum, and restarts it at the count it runs, within its range", async () => {
        const app = createTestApp({
            id: "app-1",
            autoscalingEnabled: true,
            autoscalingMinReplicas: 2,
            autoscalingMaxReplicas: 5,
            cpuReservation: 100,
        });
        vi.mocked(rolloutService.runningRollouts).mockResolvedValue(
            new Map([["app-1", { id: "r1", appId: "app-1", deploymentId: "d1" }]]),
        );
        vi.mocked(workloadDesiredService.specOf).mockResolvedValue(appRuntimeSpec(app, IMAGE));
        vi.mocked(rolloutService.open).mockResolvedValue("r2");
        vi.mocked(rolloutService.waitForEnd).mockResolvedValue({ status: "APPLIED", errorMessage: null });
        vi.mocked(dataAccess.client.app.findUnique).mockResolvedValue({ liveReplicas: 4 } as never);
        const replicasOpened = () => vi.mocked(rolloutService.open).mock.lastCall?.[2].replicas;

        await deploymentService.startApp(app);
        expect(replicasOpened()).toBe(2);
        await deploymentService.restartApp(app, false);
        expect(replicasOpened()).toBe(4);
        vi.mocked(dataAccess.client.app.findUnique).mockResolvedValue({ liveReplicas: 9 } as never);
        await deploymentService.restartApp(app, false);
        expect(replicasOpened()).toBe(5);
    });

    it("refuses to restart an App that never deployed", async () => {
        await expect(deploymentService.restartApp(createTestApp({ id: "app-1" }))).rejects.toThrow(
            "This app has not been deployed yet.",
        );
        expect(rolloutService.open).not.toHaveBeenCalled();
    });

    it("rejects privileged Apps unless the platform operator explicitly opts in", async () => {
        const previous = process.env.FP_ENABLE_PRIVILEGED_APPS;
        try {
            delete process.env.FP_ENABLE_PRIVILEGED_APPS;
            await expect(
                deploymentService.validateDeployment(createTestApp({ securityContextPrivileged: true })),
            ).rejects.toThrow("Privileged Apps are disabled.");
            process.env.FP_ENABLE_PRIVILEGED_APPS = "false";
            await expect(
                deploymentService.validateDeployment(createTestApp({ securityContextPrivileged: true })),
            ).rejects.toThrow("Privileged Apps are disabled.");
            process.env.FP_ENABLE_PRIVILEGED_APPS = "true";
            await expect(
                deploymentService.validateDeployment(createTestApp({ securityContextPrivileged: true })),
            ).resolves.toBeUndefined();
        } finally {
            if (previous === undefined) delete process.env.FP_ENABLE_PRIVILEGED_APPS;
            else process.env.FP_ENABLE_PRIVILEGED_APPS = previous;
        }
    });

    it("rejects database autoscaling and multiple database writers", async () => {
        await expect(
            deploymentService.validateDeployment(createTestApp({ appType: "POSTGRES", replicas: 2 })),
        ).rejects.toThrow("Database Apps support one replica.");
        await expect(
            deploymentService.validateDeployment(
                createTestApp({ appType: "POSTGRES", autoscalingEnabled: true, cpuReservation: 100 }),
            ),
        ).rejects.toThrow("Database Apps support one replica.");
    });

    it("requires a CPU reservation for autoscaling", async () => {
        const app = createTestApp({
            autoscalingEnabled: true,
            autoscalingMinReplicas: 1,
            autoscalingMaxReplicas: 3,
            cpuReservation: null,
        });

        await expect(deploymentService.validateDeployment(app)).rejects.toThrow(
            "Autoscaling needs a CPU reservation: its CPU target is a share of the CPU each Replica reserves.",
        );
    });

    it("rejects autoscaling above one Replica when any Volume is not shared", async () => {
        const app = createTestApp({
            autoscalingEnabled: true,
            autoscalingMinReplicas: 1,
            autoscalingMaxReplicas: 3,
            cpuReservation: 100,
            appVolumes: [
                {
                    id: "single-replica-volume",
                    appId: "app-1",
                    containerMountPath: "/data",
                    size: 100,
                    sharedAccess: false,
                    shareWithOtherApps: false,
                    readOnly: false,
                    sharedVolumeId: null,
                    handle: "volume",
                    state: "PENDING",
                    createdAt: new Date(),
                    updatedAt: new Date(),
                },
                {
                    id: "shared-volume",
                    appId: "app-1",
                    containerMountPath: "/shared",
                    size: 100,
                    sharedAccess: true,
                    shareWithOtherApps: false,
                    readOnly: false,
                    sharedVolumeId: null,
                    handle: "volume",
                    state: "PENDING",
                    createdAt: new Date(),
                    updatedAt: new Date(),
                },
            ],
        });

        await expect(deploymentService.validateDeployment(app)).rejects.toThrow("every Volume to be shared");
    });
});

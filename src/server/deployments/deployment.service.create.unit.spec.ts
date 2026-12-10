const mocks = vi.hoisted(() => ({
    signalCompute: vi.fn(),
    registryUrl: vi.fn(),
    dlog: vi.fn(),
    reconcilePooler: vi.fn(),
    preDeploy: vi.fn(),
    vaultValues: vi.fn(),
    reconcileJobs: vi.fn(),
    saveSpec: vi.fn(),
    openRollout: vi.fn(),
    seal: vi.fn(),
    specVolumes: vi.fn(),
    prepareVolumes: vi.fn(),
    followPassword: vi.fn(),
}));

vi.mock("node:timers/promises", () => ({ setTimeout: vi.fn(async () => undefined) }));
vi.mock("@/server/apps/connection-pooler.service", () => ({ default: { reconcile: mocks.reconcilePooler } }));
vi.mock("./pre-deploy.service", () => ({ default: { run: mocks.preDeploy } }));
vi.mock("@/server/apps/database-password.service", () => ({ default: { follow: mocks.followPassword } }));
vi.mock("@/server/builds/registry.service", () => ({
    default: {
        createImmutableContainerRegistryUrlForAppId: mocks.registryUrl,
        pullCredential: async () => ({ host: "registry.fastploy.internal", username: "pull", password: "p" }),
    },
}));
vi.mock("@/server/runtime/sealed-artifact.service", () => ({ default: { sealDeployment: mocks.seal } }));
vi.mock("@/server/runtime/workload-desired.service", () => ({ default: { saveSpec: mocks.saveSpec } }));
vi.mock("@/server/runtime/rollout.service", () => ({ default: { open: mocks.openRollout } }));
vi.mock("@/server/runtime/volume.service", () => ({
    default: { specVolumes: mocks.specVolumes, prepareDeploy: mocks.prepareVolumes },
}));
vi.mock("@/server/runtime/net-config.service", () => ({ default: { publishForEnvironment: vi.fn() } }));
vi.mock("@/server/domains/app-domain.service", () => ({ default: { applyForApp: vi.fn() } }));
vi.mock("@/server/compute/security-policy.service", () => ({ signalCompute: mocks.signalCompute }));
vi.mock("@/server/deployments/deployment-logs.service", () => ({ dlog: mocks.dlog }));
vi.mock("./app-deployment.service", () => ({ default: {} }));
vi.mock("@/server/connections/zeeli-vault-link.service", () => ({
    default: { valuesForDeployment: mocks.vaultValues },
}));
vi.mock("@/server/jobs/app-job.service", () => ({ default: { reconcile: mocks.reconcileJobs } }));

import { createTestApp } from "@/__tests__/app-test.utils";
import dataAccess from "@/server/adapters/db.client";
import netConfigService from "@/server/runtime/net-config.service";
import { CryptoUtils } from "@/server/utils/crypto.utils";
import { DeploymentFailedException } from "@/shared/model/service.exception.model";
import deploymentService from "./deployment.service";

const NGINX = `nginx:1.27-alpine@sha256:${"1".repeat(64)}`;
const _POSTGRES = `postgres:18@sha256:${"2".repeat(64)}`;
const BUILT = `registry/app@sha256:${"3".repeat(64)}`;
const _BUILT_WITH_STORAGE = `registry.local/demo-app@sha256:${"4".repeat(64)}`;

const logs = () => mocks.dlog.mock.calls.map(([, message]) => message);

describe("DeploymentService.createDeployment", () => {
    beforeEach(() => {
        vi.clearAllMocks();
        mocks.seal.mockResolvedValue(new Map([["server-1", "hash"]]));
        mocks.specVolumes.mockResolvedValue([]);
        mocks.prepareVolumes.mockResolvedValue(undefined);
        mocks.preDeploy.mockResolvedValue(undefined);
        mocks.vaultValues.mockResolvedValue(undefined);
        vi.spyOn(dataAccess.client.app, "findUnique").mockResolvedValue({ desiredState: "RUNNING" } as never);
    });

    it("keeps the running version when the pre-deploy step fails", async () => {
        const app = createTestApp({ sourceType: "GITHUB", preDeployCommand: "migrate" });
        mocks.registryUrl.mockResolvedValue(BUILT);
        mocks.preDeploy.mockRejectedValue(new DeploymentFailedException("Pre-deploy step failed: exit 1"));

        await expect(deploymentService.createDeployment("deployment-1", app, "build-1")).rejects.toThrow(
            "Pre-deploy step failed",
        );

        // A build's image comes from the Compute's registry, with its pull credential sealed in the bundle.
        expect(mocks.seal.mock.calls[0]?.[2]).toMatchObject({
            registry: { host: "registry.fastploy.internal", username: "pull", password: "p" },
        });
        expect(mocks.openRollout).not.toHaveBeenCalled();
    });

    it("keeps the runtime spec its Replicas run, and refuses an image by its tag before changing anything", async () => {
        const app = createTestApp({ containerImageSource: NGINX, domains: [{ port: 80 }] } as never);
        await deploymentService.createDeployment("deployment-1", app);
        expect(mocks.saveSpec).toHaveBeenCalledWith(
            "deployment-1",
            expect.objectContaining({
                image: `docker.io/library/${NGINX}`,
                readiness: expect.objectContaining({ tcp: { port: 80 } }),
            }),
        );

        vi.clearAllMocks();
        const tagged = createTestApp({ containerImageSource: "nginx:1.27-alpine" });
        await expect(deploymentService.createDeployment("deployment-2", tagged)).rejects.toThrow(
            "nginx:1.27-alpine is not pinned to a digest, so a Server cannot run it.",
        );
        expect(mocks.saveSpec).not.toHaveBeenCalled();
        expect(mocks.preDeploy).not.toHaveBeenCalled();
        expect(mocks.openRollout).not.toHaveBeenCalled();
    });

    it("mounts the App's Volumes by their images, and grows them before its rollout opens", async () => {
        const volumes = [{ volume: "image-1", path: "/data", readOnly: false }];
        mocks.specVolumes.mockResolvedValue(volumes);
        const app = createTestApp({ containerImageSource: NGINX, appVolumes: [{ id: "volume-1" }] as never });
        await deploymentService.createDeployment("deployment-1", app);
        expect(mocks.specVolumes).toHaveBeenCalledWith(app.appVolumes);
        expect(mocks.saveSpec).toHaveBeenCalledWith("deployment-1", expect.objectContaining({ volumes }));
        expect(mocks.prepareVolumes).toHaveBeenCalledWith(app.id);
        expect(mocks.prepareVolumes).toHaveBeenCalledBefore(mocks.openRollout);
    });

    it("sets a database's changed password before its rollout replaces it", async () => {
        const app = createTestApp({ containerImageSource: NGINX });
        await deploymentService.createDeployment("deployment-1", app);
        expect(mocks.followPassword).toHaveBeenCalledExactlyOnceWith("deployment-1", app);
        expect(mocks.followPassword).toHaveBeenCalledBefore(mocks.openRollout);

        vi.clearAllMocks();
        mocks.followPassword.mockRejectedValueOnce(
            new DeploymentFailedException("PostgreSQL refused db's new password."),
        );
        await expect(deploymentService.createDeployment("deployment-2", app)).rejects.toThrow("refused");
        expect(mocks.openRollout).not.toHaveBeenCalled();
    });

    it("publishes the Compute's private addresses and names once the App is deployed", async () => {
        const app = createTestApp({ containerImageSource: NGINX });
        await deploymentService.createDeployment("deployment-1", app);
        expect(netConfigService.publishForEnvironment).toHaveBeenCalledExactlyOnceWith(app.environmentId);
    });

    it("warns about referenced Environment variables that are not set", async () => {
        const app = createTestApp({
            containerImageSource: NGINX,
            variables: { API_URL: ["$", "{{", "environment.API_URL", "}}"].join("") },
        });

        await deploymentService.createDeployment("deployment-3", app);

        expect(logs()).toContain(
            "[WARN] environment.API_URL is referenced but not set in this Environment. Using an empty value.",
        );
    });

    it("fails before writing anything when a reference variable is unresolved", async () => {
        const app = createTestApp({
            containerImageSource: NGINX,
            variables: { DATABASE_URL: ["$", "{{", "db.DATABASE_URL", "}}"].join("") },
        });

        await expect(deploymentService.createDeployment("deployment-4", app)).rejects.toThrow(
            new DeploymentFailedException(
                "These references name no service or variable in this Environment: db.DATABASE_URL.",
            ),
        );
        expect(mocks.seal).not.toHaveBeenCalled();
        expect(mocks.openRollout).not.toHaveBeenCalled();
    });

    it("sets a password from fastploy.yaml to its variable's value, and fails closed without one", async () => {
        const updateMany = vi.spyOn(dataAccess.client.appBasicAuth, "updateMany").mockResolvedValue({ count: 1 });
        const credential = (password: string) => ({
            id: "credential-1",
            appId: "app",
            username: "preview",
            password,
            passwordVariable: "PREVIEW_PASSWORD",
            createdAt: new Date(),
            updatedAt: new Date(),
        });
        const protectedApp = (password: string, variables: Record<string, string>) =>
            createTestApp({
                containerImageSource: NGINX,
                protection: "PASSWORD",
                variables,
                appBasicAuths: [credential(password), { ...credential("dashboard"), id: "c2", passwordVariable: null }],
            });

        await deploymentService.createDeployment("deployment-8", protectedApp("", { PREVIEW_PASSWORD: "opensesame" }));
        expect(updateMany).toHaveBeenCalledExactlyOnceWith({
            where: { id: "credential-1" },
            data: { password: expect.stringMatching(/^v1:/) },
        });
        expect(CryptoUtils.decrypt(updateMany.mock.calls[0][0]?.data.password as string)).toBe("opensesame");
        expect(logs()).toContain("Set the protection password from PREVIEW_PASSWORD.");
        expect(logs().join("\n")).not.toContain("opensesame");
        // The proxies take the new password from their next document, without waiting for their poll.
        expect(mocks.signalCompute).toHaveBeenCalledExactlyOnceWith("compute-1");

        updateMany.mockClear();
        mocks.signalCompute.mockClear();
        await deploymentService.createDeployment("deployment-9", protectedApp("same", { PREVIEW_PASSWORD: "same" }));
        await deploymentService.createDeployment(
            "deployment-10",
            createTestApp({ containerImageSource: NGINX, protection: "TEAM", appBasicAuths: [credential("")] }),
        );
        expect(updateMany).not.toHaveBeenCalled();
        expect(mocks.signalCompute).not.toHaveBeenCalled();

        mocks.seal.mockClear();
        mocks.openRollout.mockClear();
        await expect(deploymentService.createDeployment("deployment-11", protectedApp("old", {}))).rejects.toThrow(
            new DeploymentFailedException(
                "Password protection reads PREVIEW_PASSWORD, which has no value. Set it, then deploy again.",
            ),
        );
        expect(mocks.seal).not.toHaveBeenCalled();
        expect(mocks.openRollout).not.toHaveBeenCalled();
        updateMany.mockRestore();
    });

    it("stops before changing anything when Zeeli Vault values cannot be read", async () => {
        const app = createTestApp({ containerImageSource: NGINX, appVolumes: [{ id: "volume-1" }] as never });
        mocks.vaultValues.mockRejectedValue(
            new DeploymentFailedException("Zeeli Vault variables could not be read. Zeeli Vault could not be reached."),
        );

        await expect(deploymentService.createDeployment("deployment-7", app)).rejects.toThrow(
            "Zeeli Vault could not be reached.",
        );

        expect(mocks.seal).not.toHaveBeenCalled();
        expect(mocks.openRollout).not.toHaveBeenCalled();
    });
    it("never deploys an autoscaled App below the Replicas the autoscaler runs now (invariant 15)", async () => {
        const app = createTestApp({
            containerImageSource: NGINX,
            autoscalingEnabled: true,
            autoscalingMinReplicas: 2,
            autoscalingMaxReplicas: 8,
            cpuReservation: 250,
        });
        const deployWhileRunning = async (liveReplicas: number | null) => {
            vi.mocked(dataAccess.client.app.findUnique).mockResolvedValue({
                desiredState: "RUNNING",
                liveReplicas,
            } as never);
            await deploymentService.createDeployment("deployment-1", app);
            return mocks.openRollout.mock.lastCall?.[2].replicas;
        };

        expect(await deployWhileRunning(5)).toBe(5);
        // Never below the minimum, never past the maximum the new settings allow.
        expect(await deployWhileRunning(1)).toBe(2);
        expect(await deployWhileRunning(12)).toBe(8);
        // A first deploy starts at the minimum.
        expect(await deployWhileRunning(null)).toBe(2);
    });

    it("opens a rollout of the App's Replicas with its timing, none for a stopped App", async () => {
        await deploymentService.createDeployment(
            "deployment-1",
            createTestApp({ containerImageSource: NGINX, replicas: 3 }),
        );
        expect(mocks.openRollout).toHaveBeenCalledWith("deployment-1", expect.any(String), {
            strategy: "ROLLING",
            replicas: 3,
            drainSeconds: 5,
            minReadySeconds: 10,
            progressDeadlineSeconds: 300,
            autoscaleMinReplicas: null,
            autoscaleMaxReplicas: null,
            autoscaleCpuPercent: null,
        });
        expect(logs()).toContain("Sealed the variables to 1 Servers.");
        expect(mocks.preDeploy).not.toHaveBeenCalled();

        await deploymentService.createDeployment(
            "deployment-2",
            createTestApp({ containerImageSource: NGINX, replicas: 3, desiredState: "STOPPED" } as never),
        );
        expect(mocks.openRollout).toHaveBeenLastCalledWith(
            "deployment-2",
            expect.any(String),
            expect.objectContaining({ replicas: 0 }),
        );
        await deploymentService.createDeployment(
            "deployment-3",
            createTestApp({
                containerImageSource: NGINX,
                autoscalingEnabled: true,
                autoscalingMinReplicas: 2,
                autoscalingMaxReplicas: 6,
                autoscalingCpuUtilization: 60,
                cpuReservation: 100,
            }),
        );
        // The autoscaler's range and target travel with the rollout, as the App's settings were when it deployed.
        expect(mocks.openRollout).toHaveBeenLastCalledWith(
            "deployment-3",
            expect.any(String),
            expect.objectContaining({
                replicas: 2,
                autoscaleMinReplicas: 2,
                autoscaleMaxReplicas: 6,
                autoscaleCpuPercent: 60,
            }),
        );
    });

    it("runs the pre-deploy step of the Deployment, its spec and variables sealed, before the rollout", async () => {
        const app = createTestApp({ containerImageSource: NGINX, preDeployCommand: "migrate" });
        await deploymentService.createDeployment("deployment-1", app);
        expect(mocks.preDeploy).toHaveBeenCalledWith("deployment-1", app);
        expect(mocks.saveSpec.mock.invocationCallOrder[0]).toBeLessThan(mocks.preDeploy.mock.invocationCallOrder[0]);
        expect(mocks.seal.mock.invocationCallOrder[0]).toBeLessThan(mocks.preDeploy.mock.invocationCallOrder[0]);
        expect(mocks.preDeploy.mock.invocationCallOrder[0]).toBeLessThan(mocks.openRollout.mock.invocationCallOrder[0]);
    });

    it("seals resolved variables and Zeeli Vault values to the Servers, logging no value", async () => {
        const reference = ["$", "{{", "environment.DATABASE_URL", "}}"].join("");
        const app = createTestApp({
            containerImageSource: NGINX,
            appPorts: [{ port: 3000 }] as never,
            variables: { DATABASE_URL: reference, API_KEY: "from-app" },
        });
        app.environment = { ...app.environment, sharedVariables: { DATABASE_URL: "postgres://secret" } };
        mocks.vaultValues.mockResolvedValue({
            values: { API_KEY: "from-vault", TOKEN: "vault-secret" },
            version: 12,
            projectName: "shop",
            environmentName: "production",
        });
        await deploymentService.createDeployment("deployment-5", app);
        const bundle = JSON.stringify(mocks.seal.mock.calls[0]?.[2]);
        expect(bundle).toContain("postgres://secret");
        expect(bundle).toContain("from-app");
        expect(bundle).toContain("vault-secret");
        expect(bundle).not.toContain("from-vault");
        expect(logs()).toEqual(
            expect.arrayContaining([
                "Read 2 variables from Zeeli Vault version 12 (shop / production).",
                "App variables replace these Zeeli Vault variables: API_KEY.",
            ]),
        );
        expect(logs().join("\n")).not.toContain("secret");
    });
});

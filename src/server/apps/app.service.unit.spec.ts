import { createHash } from "node:crypto";
import { createTestApp } from "@/__tests__/app-test.utils";
import {
    ApiNotFoundException,
    DeploymentFailedException,
    DeploymentRetryingError,
} from "@/shared/model/service.exception.model";
import { DEFAULT_TRAFFIC_SETTINGS } from "@/shared/model/traffic-protection.model";

const dataAccessMocks = vi.hoisted(() => ({
    environmentFindFirst: vi.fn(),
    appCreate: vi.fn(),
    appFindFirst: vi.fn(),
    appFindFirstOrThrow: vi.fn(),
    appFindMany: vi.fn(),
    appCount: vi.fn(),
    appPortCreate: vi.fn(),
    appPortFindMany: vi.fn(),
    appFileMountFindMany: vi.fn(),
    appFindUniqueOrThrow: vi.fn(),
    appFindUnique: vi.fn(),
    appUpdate: vi.fn(),
    environmentVariablesFindUnique: vi.fn().mockResolvedValue(null),
    exposure: { findFirst: vi.fn(), findMany: vi.fn(), create: vi.fn(), update: vi.fn(), delete: vi.fn() },
}));
const deploymentMocks = vi.hoisted(() => ({
    createDeployment: vi.fn(),
    dlog: vi.fn(),
    run: vi.fn(),
    pending: vi.fn(),
    reserveRetry: vi.fn(),
    withMutableApp: vi.fn(async (_appId: string, operation: () => Promise<unknown>) => operation()),
    withMutableApps: vi.fn(async (_appIds: string[], operation: () => Promise<unknown>) => operation()),
    claimBuildWaiters: vi.fn().mockResolvedValue([]),
}));

vi.mock("../utils/live-changes.utils", () => ({ liveChanges: { publish: vi.fn() } }));
vi.mock("@/server/adapters/db.client", () => ({
    default: {
        client: {
            restoreRun: { findFirst: vi.fn().mockResolvedValue(null) },
            stackMember: { findFirst: vi.fn().mockResolvedValue(null) },
            $transaction: vi.fn(async (operation: (tx: unknown) => Promise<unknown>) => operation("tx")),
            environment: { findFirst: dataAccessMocks.environmentFindFirst },
            environmentVariables: { findUnique: dataAccessMocks.environmentVariablesFindUnique },
            app: {
                create: dataAccessMocks.appCreate,
                findFirst: dataAccessMocks.appFindFirst,
                findFirstOrThrow: dataAccessMocks.appFindFirstOrThrow,
                findMany: dataAccessMocks.appFindMany,
                findUniqueOrThrow: dataAccessMocks.appFindUniqueOrThrow,
                findUnique: dataAccessMocks.appFindUnique,
                update: dataAccessMocks.appUpdate,
                count: dataAccessMocks.appCount,
            },
            appPort: { create: dataAccessMocks.appPortCreate, findMany: dataAccessMocks.appPortFindMany },
            appFileMount: { findMany: dataAccessMocks.appFileMountFindMany },
            appPublicPort: dataAccessMocks.exposure,
            containerRegistryConnection: { findMany: vi.fn().mockResolvedValue([]) },
        },
    },
}));
vi.mock("@/server/deployments/app-deployment.service", () => ({
    default: {
        run: deploymentMocks.run,
        withMutableApps: deploymentMocks.withMutableApps,
        withMutableApp: deploymentMocks.withMutableApp,
        getPendingForCompute: deploymentMocks.pending,
        reserveRetryInTransaction: deploymentMocks.reserveRetry,
        claimBuildWaiters: deploymentMocks.claimBuildWaiters,
    },
}));
vi.mock("@/server/deployments/deployment.service", () => ({
    default: { createDeployment: deploymentMocks.createDeployment },
}));
vi.mock("@/server/builds/build.service", () => ({ default: {} }));
vi.mock("@/server/deployments/deployment-logs.service", () => ({ default: {}, dlog: deploymentMocks.dlog }));
const activityMocks = vi.hoisted(() => ({ record: vi.fn() }));
const accessMocks = vi.hoisted(() => ({ applyForApp: vi.fn(), applyPublic: vi.fn(), signal: vi.fn() }));
vi.mock("@/server/domains/app-domain.service", () => ({ default: { applyForApp: accessMocks.applyForApp } }));
vi.mock("@/server/apps/public-database.service", () => ({ default: { apply: accessMocks.applyPublic } }));
vi.mock("@/server/compute/security-policy.service", () => ({ signalCompute: accessMocks.signal }));
vi.mock("@/server/compute/security-activity.service", () => ({ default: { record: activityMocks.record } }));
const netConfigMocks = vi.hoisted(() => ({ publishForEnvironment: vi.fn(), publish: vi.fn() }));
vi.mock("@/server/runtime/net-config.service", () => ({ default: netConfigMocks }));

import dataAccess from "@/server/adapters/db.client";
import { rolloutSignal } from "../signals/rollout.signal";
import { CryptoUtils } from "../utils/crypto.utils";
import { EnvVarUtils } from "../utils/env-var.utils";
import { liveChanges } from "../utils/live-changes.utils";
import appService from "./app.service";

describe("app.service", () => {
    beforeEach(() => {
        vi.restoreAllMocks();
        vi.clearAllMocks();
    });

    it("counts other Apps in the organization one push to the same repository and branch redeploys", async () => {
        dataAccessMocks.appCount.mockResolvedValue(2);
        const app = { id: "app-1", githubRepositoryOwner: "acme", githubRepositoryName: "mono", gitBranch: "main" };

        await expect(appService.countPushDeploySiblings("org-1", app)).resolves.toBe(2);
        expect(dataAccessMocks.appCount).toHaveBeenCalledWith({
            where: {
                id: { not: "app-1" },
                project: { organizationId: "org-1" },
                sourceType: "GITHUB",
                githubRepositoryOwner: "acme",
                githubRepositoryName: "mono",
                gitBranch: "main",
                autoDeploy: true,
                deployTrigger: "PUSH",
                previewSourceAppId: null,
                deletionStatus: null,
            },
        });
        await expect(appService.countPushDeploySiblings("org-1", { ...app, gitBranch: null })).resolves.toBe(0);
        expect(dataAccessMocks.appCount).toHaveBeenCalledTimes(1);
    });

    it("retries later pending requests after a transient failure and honors recovery cancellation", async () => {
        const controller = new AbortController();
        deploymentMocks.pending.mockResolvedValue([
            { id: "request-1", appId: "app-1", forceBuild: false },
            { id: "request-2", appId: "app-2", forceBuild: true },
            { id: "request-3", appId: "app-3", forceBuild: false },
        ]);
        const deploy = vi
            .spyOn(appService, "buildAndDeploy")
            .mockRejectedValueOnce(new Error("registry unavailable"))
            .mockImplementationOnce(async () => {
                controller.abort();
                return "request-2";
            });
        vi.spyOn(console, "error").mockImplementation(() => undefined);
        await appService.reconcileDeploymentsForCompute("compute-1", {
            includeBuilding: false,
            signal: controller.signal,
        });
        expect(deploymentMocks.pending).toHaveBeenCalledWith("compute-1", false);
        expect(deploy).toHaveBeenCalledTimes(2);
        expect(deploy).toHaveBeenLastCalledWith("app-2", true, "request-2");
    });

    it("answers a deploy a person waits on as started while it retries, and with its reason when it cannot succeed", async () => {
        const deploy = vi
            .spyOn(appService, "buildAndDeploy")
            .mockRejectedValueOnce(new DeploymentRetryingError("deployment-1", new Error("Compute Agent is offline.")))
            .mockRejectedValueOnce(new DeploymentFailedException("There is no Dockerfile on main.", "BUILD"));
        const origin = { trigger: "deploy", triggeredBy: "Alex" } as const;
        await expect(appService.requestDeploy("app-1", false, undefined, undefined, origin)).resolves.toBe(
            "deployment-1",
        );
        expect(deploy).toHaveBeenCalledWith("app-1", false, undefined, undefined, origin);
        await expect(appService.requestDeploy("app-1", false)).rejects.toThrow("There is no Dockerfile on main.");
    });

    it("answers a rollback whose deploy retries with its new Deployment", async () => {
        vi.spyOn(appService, "buildAndDeploy").mockImplementationOnce(async (_appId, _force, deploymentId) => {
            throw new DeploymentRetryingError(deploymentId ?? "", new Error("Compute Agent is offline."));
        });
        deploymentMocks.reserveRetry.mockResolvedValue({ image: null });
        const deploymentId = await appService.redeployPrevious("app-1", "earlier-deployment", {
            trigger: "rollback",
            triggeredBy: "Alex",
        });
        expect(deploymentId).not.toBe("earlier-deployment");
    });

    it("rolls back by deploying an earlier Deployment's snapshot under a new id", async () => {
        const deploy = vi.spyOn(appService, "buildAndDeploy").mockResolvedValue("ignored");
        deploymentMocks.reserveRetry.mockResolvedValue({ image: null });
        const origin = { trigger: "rollback", triggeredBy: "Alex" } as const;
        const deploymentId = await appService.redeployPrevious("app-1", "earlier-deployment", origin);
        expect(deploymentMocks.reserveRetry).toHaveBeenCalledWith(
            "tx",
            "app-1",
            "earlier-deployment",
            deploymentId,
            origin,
        );
        expect(deploy).toHaveBeenCalledWith("app-1", false, deploymentId);
        expect(deploymentId).not.toBe("earlier-deployment");
    });

    it("deploys another tag of an image App's repository, and nothing for an App that builds", async () => {
        const save = vi.spyOn(appService, "save").mockResolvedValue(createTestApp() as never);
        const deploy = vi.spyOn(appService, "buildAndDeploy").mockResolvedValue("deployment-1");
        const image = { id: "app-1", sourceType: "CONTAINER", containerImageSource: "ghcr.io/acme/web:old" };

        const origin = { trigger: "cli", triggeredBy: "Alex" } as const;
        await expect(appService.deployImage(image, "abc123", origin)).resolves.toBe("deployment-1");
        expect(save).toHaveBeenCalledWith({ id: "app-1", containerImageSource: "ghcr.io/acme/web:abc123" });
        expect(save.mock.invocationCallOrder[0]).toBeLessThan(deploy.mock.invocationCallOrder[0]);
        expect(deploy).toHaveBeenCalledWith("app-1", true, undefined, undefined, origin);

        await expect(appService.deployImage(image, "ghcr.io/evil/web:1", origin)).rejects.toThrow(
            "ghcr.io/evil/web:1 is another repository than ghcr.io/acme/web.",
        );
        await expect(
            appService.deployImage({ id: "app-1", sourceType: "GITHUB", containerImageSource: null }, "v1", origin),
        ).rejects.toThrow("Only Apps that deploy a container image accept a tag.");
        expect(save).toHaveBeenCalledTimes(1);
        expect(deploy).toHaveBeenCalledTimes(1);
    });

    it("never loads secret or ciphertext columns for page and REST API reads", async () => {
        const stored = createApp();
        dataAccessMocks.appFindFirst.mockResolvedValue(stored);
        dataAccessMocks.appFindMany.mockResolvedValue([stored]);
        const viewQuery = expect.objectContaining({
            omit: {
                encryptedVariables: true,
                encryptedPreviewVariables: true,
                gitToken: true,
                containerRegistryPassword: true,
                dockerBuildArgs: true,
                deployHookIdHash: true,
                vaultDigest: true,
                vaultDigestVersion: true,
            },
            include: expect.objectContaining({
                environment: { include: { compute: { omit: { agentCredentialHash: true } } } },
                appFileMounts: { omit: { content: true } },
                appBasicAuths: { omit: { password: true } },
            }),
        });

        await appService.getExtendedById(stored.id);
        await appService.getExtendedById(stored.id);
        await appService.getAllAppsByProjectID(stored.projectId);
        await appService.getAllForOrganization("org-1");

        expect(dataAccessMocks.appFindFirst.mock.calls).toEqual([[viewQuery], [viewQuery]]);
        expect(dataAccessMocks.appFindMany.mock.calls).toEqual([[viewQuery], [viewQuery]]);
    });

    it("does not find an App deleted while its page reads it", async () => {
        dataAccessMocks.appFindFirst.mockResolvedValue(null);
        dataAccessMocks.appFindFirstOrThrow.mockRejectedValue(new Error("No record was found for a query."));

        await expect(appService.getExtendedById("demo-app")).rejects.toBeInstanceOf(ApiNotFoundException);
    });

    it("loads credentials, but never the agent credential hash, for execution reads", async () => {
        dataAccessMocks.appFindFirstOrThrow.mockResolvedValue(createApp());

        await appService.getExtendedForExecution("demo-app");

        const [query] = dataAccessMocks.appFindFirstOrThrow.mock.lastCall ?? [];
        expect(query).not.toHaveProperty("omit");
        expect(query.include).toMatchObject({
            environment: { include: { compute: { omit: { agentCredentialHash: true } } } },
            appFileMounts: true,
            appBasicAuths: true,
        });
    });

    it("stores only the hash of a Deploy hook ID and returns the ID only when it makes one", async () => {
        const sha256 = (value: string) => createHash("sha256").update(value).digest("hex");
        dataAccessMocks.appFindUniqueOrThrow.mockResolvedValueOnce({ deployHookIdHash: null });

        const created = await appService.issueDeployHookId("demo-app");

        if (!created.created) throw new Error("expected a new Webhook ID");
        expect(created.deployHookId).toMatch(/^[a-f0-9]{64}$/);
        expect(dataAccessMocks.appUpdate).toHaveBeenCalledWith({
            where: { id: "demo-app" },
            data: { deployHookIdHash: sha256(created.deployHookId) },
        });
        expect(liveChanges.publish).toHaveBeenCalledWith({ topic: "app", id: "demo-app" });

        dataAccessMocks.appFindUniqueOrThrow.mockResolvedValue({ deployHookIdHash: sha256(created.deployHookId) });
        await expect(appService.issueDeployHookId("demo-app")).resolves.toEqual({ created: false });
        expect(dataAccessMocks.appUpdate).toHaveBeenCalledTimes(1);

        const rotated = await appService.issueDeployHookId("demo-app", true);
        expect(rotated).toMatchObject({ created: true });
        expect(rotated).not.toEqual(created);

        await appService.getByDeployHookId(created.deployHookId);
        expect(dataAccessMocks.appFindUnique).toHaveBeenCalledWith({
            where: { deployHookIdHash: sha256(created.deployHookId) },
        });
    });

    it("persists App public ports when saving an extended App", async () => {
        vi.spyOn(appService, "save").mockResolvedValue({ id: "demo-app" } as never);
        vi.spyOn(appService, "saveVolume").mockResolvedValue({} as never);
        vi.spyOn(appService, "saveFileMount").mockResolvedValue({} as never);
        vi.spyOn(appService, "savePort").mockResolvedValue({} as never);
        vi.spyOn(appService, "saveBasicAuth").mockResolvedValue({} as never);
        vi.spyOn(appService, "getExtendedById").mockResolvedValue(createApp({}) as never);
        const savePublicPort = vi.spyOn(appService, "savePublicPort").mockResolvedValue({} as never);

        await appService.saveAppExtendedModel(
            createApp({
                publicPorts: [
                    {
                        id: "node-port-1",
                        appId: "demo-app",
                        computeId: "compute-1",
                        port: 300,
                        publicPort: 30080,
                        protocol: "TCP",
                        keepClientAddress: false,
                        createdAt: new Date(),
                        updatedAt: new Date(),
                    },
                ],
            }),
        );

        expect(savePublicPort).toHaveBeenCalledWith(
            expect.objectContaining({
                id: "node-port-1",
                appId: "demo-app",
                port: 300,
                publicPort: 30080,
                protocol: "TCP",
            }),
            undefined,
        );
    });

    it("tells open pages of the Project and the Organization about a new App", async () => {
        dataAccessMocks.environmentFindFirst.mockResolvedValue({ id: "environment-1", organizationId: "org-1" });
        dataAccessMocks.appCreate.mockResolvedValue({
            id: "app-postgresql",
            name: "PostgreSQL",
            projectId: "project-1",
            environmentId: "environment-1",
        });
        dataAccessMocks.appPortCreate.mockResolvedValue({});

        await appService.save({
            name: "PostgreSQL",
            projectId: "project-1",
            environmentId: "environment-1",
        });

        expect(liveChanges.publish).toHaveBeenCalledWith({
            topic: "app",
            id: "app-postgresql",
            projectId: "project-1",
        });
        expect(liveChanges.publish).toHaveBeenCalledWith({ topic: "organization", id: "org-1", kind: "apps" });
    });

    it("does not announce deployment activity when a completed build request is already applied", async () => {
        deploymentMocks.run.mockResolvedValue(undefined);

        await appService.completeBuild("demo-app", "deployment-1", "build-1", "abc123");

        expect(deploymentMocks.run).toHaveBeenCalledTimes(1);
        expect(deploymentMocks.dlog).not.toHaveBeenCalled();
        expect(deploymentMocks.createDeployment).not.toHaveBeenCalled();
    });

    it("announces a completed build after the durable request is admitted", async () => {
        deploymentMocks.run.mockImplementation(async (_appId, _deploymentId, operation) => {
            await operation(createApp(), {
                buildJobName: "build-1",
                buildDigest: "sha256:built",
                gitCommitHash: "abc123",
                createdAt: new Date(0),
            });
        });

        await appService.completeBuild("demo-app", "deployment-1", "build-1", "abc123");

        expect(deploymentMocks.dlog).toHaveBeenCalledWith(
            "deployment-1",
            'Starting deployment with output from build "build-1"',
        );
        expect(deploymentMocks.createDeployment).toHaveBeenCalledWith(
            "deployment-1",
            expect.anything(),
            "sha256:built",
        );
        expect(rolloutSignal.publish).toHaveBeenCalledWith({ appId: "demo-app", deploymentId: "deployment-1" });
    });
});

const createApp = createTestApp;

it("replaces an App's credentials with fastploy.yaml's one, whose password a Deployment reads later", async () => {
    dataAccessMocks.appFindUniqueOrThrow.mockResolvedValue({ id: "demo-app", projectId: "demo-project" });
    const tx = { appBasicAuth: { deleteMany: vi.fn(), create: vi.fn() } };
    vi.mocked(dataAccess.client.$transaction).mockImplementationOnce(async (operation) =>
        (operation as unknown as (client: typeof tx) => Promise<unknown>)(tx),
    );

    await appService.setFileBasicAuth("demo-app", "preview", "PREVIEW_PASSWORD");

    expect(deploymentMocks.withMutableApp).toHaveBeenCalledWith("demo-app", expect.any(Function));
    expect(tx.appBasicAuth.deleteMany).toHaveBeenCalledWith({ where: { appId: "demo-app" } });
    expect(tx.appBasicAuth.create).toHaveBeenCalledWith({
        data: { appId: "demo-app", username: "preview", passwordVariable: "PREVIEW_PASSWORD", password: "" },
    });
    expect(tx.appBasicAuth.deleteMany.mock.invocationCallOrder[0]).toBeLessThan(
        tx.appBasicAuth.create.mock.invocationCallOrder[0],
    );
    expect(liveChanges.publish).toHaveBeenCalledWith(expect.objectContaining({ topic: "app", id: "demo-app" }));
});

it("refuses a protection Fastploy does not know before saving anything", async () => {
    await expect(appService.save({ id: "demo-app", protection: "EVERYONE" })).rejects.toThrow(
        "protection: Choose NONE, PASSWORD or TEAM.",
    );
    expect(dataAccessMocks.appFindFirst).not.toHaveBeenCalled();
});

it("encrypts explicit Docker build args at rest and decrypts only execution and snapshot reads", async () => {
    vi.stubEnv("FP_ENCRYPTION_KEY", "test-build-args-key");
    try {
        const dockerBuildArgs = JSON.stringify({ TOKEN: "private-build-token" });
        dataAccessMocks.environmentFindFirst.mockResolvedValue({ id: "demo-environment", organizationId: "org-1" });
        dataAccessMocks.appCreate.mockResolvedValue(createApp());
        await appService.save(
            { name: "Demo", projectId: "demo-project", environmentId: "demo-environment", dockerBuildArgs },
            false,
        );
        const encrypted = dataAccessMocks.appCreate.mock.lastCall?.[0].data.dockerBuildArgs;
        expect(encrypted).toMatch(/^v1:/);
        expect(encrypted).not.toContain("private-build-token");
        expect(CryptoUtils.decrypt(encrypted)).toBe(dockerBuildArgs);
        const stored = createApp({ dockerBuildArgs: encrypted });
        dataAccessMocks.appFindFirstOrThrow.mockResolvedValue(stored);
        expect((await appService.getExtendedForSnapshot(stored.id)).dockerBuildArgs).toBe(dockerBuildArgs);
        expect((await appService.getExtendedForExecution(stored.id)).dockerBuildArgs).toBe(dockerBuildArgs);
    } finally {
        vi.unstubAllEnvs();
    }
});

it("encrypts health check headers at rest, and decrypts them for pages and execution", async () => {
    vi.stubEnv("FP_ENCRYPTION_KEY", "test-headers-key");
    try {
        const headers = JSON.stringify([{ name: "Authorization", value: "Bearer probe-token" }]);
        dataAccessMocks.environmentFindFirst.mockResolvedValue({ id: "demo-environment", organizationId: "org-1" });
        dataAccessMocks.appCreate.mockResolvedValue(createApp());
        const create = async (healthCheckHttpHeadersJson: string | null) => {
            await appService.save(
                {
                    name: "Demo",
                    projectId: "demo-project",
                    environmentId: "demo-environment",
                    healthCheckHttpHeadersJson,
                },
                false,
            );
            return dataAccessMocks.appCreate.mock.lastCall?.[0].data.healthCheckHttpHeadersJson;
        };
        const encrypted = await create(headers);
        expect(encrypted).toMatch(/^v1:/);
        expect(encrypted).not.toContain("probe-token");
        expect(CryptoUtils.decrypt(encrypted)).toBe(headers);
        await expect(create("")).resolves.toBeNull();
        await expect(create(null)).resolves.toBeNull();

        const stored = createApp({ healthCheckHttpHeadersJson: encrypted });
        dataAccessMocks.appFindFirst.mockResolvedValue(stored);
        dataAccessMocks.appFindFirstOrThrow.mockResolvedValue(stored);
        expect((await appService.getExtendedById(stored.id)).healthCheckHttpHeadersJson).toBe(headers);
        expect((await appService.getExtendedForExecution(stored.id)).healthCheckHttpHeadersJson).toBe(headers);
        dataAccessMocks.appFindMany.mockResolvedValue([stored, createApp({ healthCheckHttpHeadersJson: null })]);
        const listed = await appService.getAllForOrganization(stored.project.organizationId);
        expect(listed.map((app) => app.healthCheckHttpHeadersJson)).toEqual([headers, null]);
    } finally {
        vi.unstubAllEnvs();
    }
});

it("encrypts App variables and file mounts at rest, and decrypts them only for execution and snapshots", async () => {
    vi.stubEnv("FP_ENCRYPTION_KEY", "test-variables-key");
    try {
        const variables = { DATABASE_URL: "postgres://private", PEM: "line one\nline two" };
        dataAccessMocks.environmentFindFirst.mockResolvedValue({ id: "demo-environment", organizationId: "org-1" });
        dataAccessMocks.appCreate.mockResolvedValue(createApp());
        await appService.save(
            { name: "Demo", projectId: "demo-project", environmentId: "demo-environment", variables },
            false,
        );
        const { data } = dataAccessMocks.appCreate.mock.lastCall?.[0] ?? {};
        expect(data).not.toHaveProperty("variables");
        await appService.save(
            {
                name: "Copy",
                projectId: "demo-project",
                environmentId: "demo-environment",
                encryptedVariables: "v1:stale",
            },
            false,
        );
        expect(dataAccessMocks.appCreate.mock.lastCall?.[0].data).not.toHaveProperty("encryptedVariables");
        expect(data.encryptedVariables).toMatch(/^v1:/);
        expect(data.encryptedVariables).not.toContain("private");

        const { variables: _plain, ...row } = createApp({
            appFileMounts: [
                {
                    id: "mount-1",
                    appId: "demo-app",
                    containerMountPath: "/etc/app.conf",
                    content: CryptoUtils.encrypt("secret=1"),
                    createdAt: new Date(0),
                    updatedAt: new Date(0),
                },
            ],
        });
        const stored = { ...row, encryptedVariables: data.encryptedVariables };
        dataAccessMocks.appFindFirstOrThrow.mockResolvedValue(stored);
        dataAccessMocks.appFindMany.mockResolvedValue([stored]);

        dataAccessMocks.appFileMountFindMany.mockResolvedValue(row.appFileMounts);
        expect(await appService.getFileMountsWithContent(stored.id)).toEqual([
            expect.objectContaining({ content: "secret=1" }),
        ]);
        expect(dataAccessMocks.appFileMountFindMany).toHaveBeenCalledWith({ where: { appId: stored.id } });
        const snapshot = await appService.getExtendedForSnapshot(stored.id);
        expect(snapshot.variables).toEqual(variables);
        expect(snapshot.environment.sharedVariables).toEqual({});
        expect(snapshot).not.toHaveProperty("encryptedVariables");
        const execution = await appService.getExtendedForExecution(stored.id);
        expect(execution.variables).toEqual(variables);
        expect(execution.appFileMounts[0].content).toBe("secret=1");
    } finally {
        vi.unstubAllEnvs();
    }
});

it("allows the same native App port over distinct protocols and rejects duplicate protocol", async () => {
    vi.spyOn(appService, "getExtendedById").mockResolvedValue(createApp());
    dataAccessMocks.appPortFindMany.mockResolvedValue([{ id: "tcp-port", port: 53, protocol: "TCP" }]);
    await appService.savePort({ appId: "demo-app", port: 53, protocol: "UDP" });
    expect(dataAccessMocks.appPortCreate).toHaveBeenCalledWith({
        data: { appId: "demo-app", port: 53, protocol: "UDP" },
    });
    await expect(appService.savePort({ appId: "demo-app", port: 53, protocol: "TCP" })).rejects.toThrow(
        "already configured",
    );
});

it("returns an App only to its own organization", async () => {
    const app = createApp();
    dataAccessMocks.appFindFirst.mockResolvedValue(app);

    await expect(appService.getExtendedByIdForOrganization(app.project.organizationId, app.id)).resolves.toEqual(app);
    expect(dataAccessMocks.appFindFirst).toHaveBeenCalledWith(
        expect.objectContaining({ where: { id: app.id, project: { organizationId: app.project.organizationId } } }),
    );
    expect(dataAccessMocks.appFindFirst.mock.lastCall?.[0]).toHaveProperty("omit.encryptedVariables", true);
    dataAccessMocks.appFindFirst.mockResolvedValue(null);
    await expect(appService.getExtendedByIdForOrganization("other-organization", app.id)).resolves.toBeNull();
});

it("takes the snapshots of several Apps in one Environment with one read of each kind", async () => {
    vi.stubEnv("FP_ENCRYPTION_KEY", "test-snapshot-key");
    try {
        const dbHost = ["$", "{{", "db.HOST", "}}"].join("");
        const { variables: _web, ...webRow } = createApp({ id: "web", name: "Web" });
        const { variables: _preview, ...previewRow } = createApp({
            id: "preview",
            name: "Preview",
            previewSourceAppId: "web",
        });
        dataAccessMocks.environmentVariablesFindUnique.mockResolvedValueOnce({
            encryptedVariables: EnvVarUtils.encrypt({ DOMAIN: "shop.test" }),
        });
        dataAccessMocks.appFindMany.mockImplementation(
            async (args: { include?: unknown; select?: { encryptedPreviewVariables?: boolean } }) => {
                if (args.include)
                    return [
                        { ...webRow, encryptedVariables: EnvVarUtils.encrypt({ DB: dbHost }) },
                        { ...previewRow, encryptedVariables: null },
                    ];
                if (args.select?.encryptedPreviewVariables)
                    return [{ id: "web", encryptedPreviewVariables: EnvVarUtils.encrypt({ PREVIEW_DB: dbHost }) }];
                return [
                    {
                        id: "db",
                        name: "db",
                        appType: "APP",
                        connectionPooling: false,
                        startCommand: null,
                        encryptedVariables: null,
                        appPorts: [{ port: 5432, protocol: "TCP" }],
                        domains: [],
                        stackMemberships: [],
                    },
                ];
            },
        );

        const {
            snapshots: [web, preview],
        } = await appService.getSnapshotsForEnvironment("demo-environment", ["web", "preview"]);

        expect(web.variables).toEqual({ DB: dbHost });
        expect(web.environment).toMatchObject({
            sharedVariables: { DOMAIN: "shop.test" },
            serviceVariables: { db: { HOST: "svc-db" } },
            serviceEndpoints: ["svc-db:5432"],
        });
        expect(preview.variables).toEqual({ PREVIEW_DB: dbHost });
        expect(preview.environment.serviceEndpoints).toEqual(["svc-db:5432"]);
        expect(dataAccessMocks.appFindMany).toHaveBeenCalledTimes(3);
        expect(dataAccessMocks.environmentVariablesFindUnique).toHaveBeenCalledOnce();
    } finally {
        vi.unstubAllEnvs();
    }
});

it("names the problem of an App whose reference to a database without a port can't resolve, beside the others' snapshots", async () => {
    vi.stubEnv("FP_ENCRYPTION_KEY", "test-snapshot-key");
    try {
        const reference = ["$", "{{", "olddb.DATABASE_URL", "}}"].join("");
        const { variables: _reports, ...reportsRow } = createApp({ id: "reports", name: "Reports" });
        const { variables: _web, ...webRow } = createApp({ id: "web", name: "Web" });
        dataAccessMocks.environmentVariablesFindUnique.mockResolvedValueOnce(null);
        dataAccessMocks.appFindMany.mockImplementation(async (args: { include?: unknown }) => {
            if (args.include)
                return [
                    { ...reportsRow, encryptedVariables: EnvVarUtils.encrypt({ DATABASE_URL: reference }) },
                    { ...webRow, encryptedVariables: null },
                ];
            return [
                {
                    id: "olddb",
                    name: "olddb",
                    appType: "POSTGRES",
                    connectionPooling: false,
                    startCommand: null,
                    encryptedVariables: null,
                    appPorts: [],
                    domains: [],
                    stackMemberships: [],
                },
            ];
        });

        const { snapshots, problems } = await appService.getSnapshotsForEnvironment("demo-environment", [
            "reports",
            "web",
        ]);

        expect(snapshots.map(({ id }) => id)).toEqual(["web"]);
        expect(problems).toEqual(
            new Map([
                [
                    "reports",
                    "olddb.DATABASE_URL can't be read: Configure the database TCP port in App ports. Expected 5432, or one unambiguous custom TCP port.",
                ],
            ]),
        );
    } finally {
        vi.unstubAllEnvs();
    }
});

it("publishes net.config for the App's Environment when its traffic rules change, unless a transaction holds them", async () => {
    dataAccessMocks.environmentFindFirst.mockResolvedValue({ id: "demo-environment", organizationId: "org-1" });
    dataAccessMocks.appCreate.mockResolvedValue(createApp({ environmentId: "demo-environment" }));
    const app = { name: "Demo", projectId: "demo-project", environmentId: "demo-environment" };

    await appService.save({ ...app, outboundTraffic: "DENY_ALL" }, false);
    expect(netConfigMocks.publishForEnvironment).toHaveBeenCalledExactlyOnceWith("demo-environment");

    netConfigMocks.publishForEnvironment.mockClear();
    await appService.save({ ...app, cpuLimit: 500 }, false);
    await appService.save({ ...app, inboundTraffic: "DENY_ALL" }, false, dataAccess.client as never);
    expect(netConfigMocks.publishForEnvironment).not.toHaveBeenCalled();
});

it("publishes net.config and the security state for the Compute when a TCP/UDP port opens or closes", async () => {
    dataAccessMocks.appFindFirstOrThrow.mockResolvedValue({
        id: "demo-app",
        projectId: "demo-project",
        environment: { computeId: "compute-1" },
    });
    dataAccessMocks.exposure.findMany.mockResolvedValue([]);
    const opened = { id: "exposure-1", appId: "demo-app", publicPort: 30000, computeId: "compute-1" };
    dataAccessMocks.exposure.create.mockResolvedValue(opened);
    await appService.savePublicPort({ appId: "demo-app", port: 5432, publicPort: 30000, protocol: "TCP" });
    expect(netConfigMocks.publish).toHaveBeenCalledExactlyOnceWith("compute-1");
    expect(accessMocks.signal).toHaveBeenCalledWith("compute-1");

    netConfigMocks.publish.mockClear();
    dataAccessMocks.exposure.findFirst.mockResolvedValue({ ...opened, app: { projectId: "demo-project" } });
    await appService.deletePublicPortById("exposure-1");
    expect(dataAccessMocks.exposure.delete).toHaveBeenCalledWith({ where: { id: "exposure-1" } });
    expect(netConfigMocks.publish).toHaveBeenCalledExactlyOnceWith("compute-1");
});

it("gives a TCP/UDP port saved without a number a free one of its Compute, and keeps it on later saves", async () => {
    dataAccessMocks.appFindFirstOrThrow.mockResolvedValue({
        id: "demo-app",
        projectId: "demo-project",
        environment: { computeId: "compute-1" },
    });
    dataAccessMocks.exposure.findMany.mockResolvedValue([]);
    dataAccessMocks.exposure.create.mockImplementation(async ({ data }: { data: object }) => data);
    vi.spyOn(Math, "random").mockReturnValue(0);
    const saved = await appService.savePublicPort({ appId: "demo-app", port: 7882, protocol: "UDP" });
    expect(saved.publicPort).toBe(10_000);
    expect(dataAccessMocks.exposure.create.mock.lastCall?.[0].data).toMatchObject({ publicPort: 10_000 });

    dataAccessMocks.exposure.findFirst.mockResolvedValue({ publicPort: 41_234, protocol: "UDP" });
    dataAccessMocks.exposure.update.mockImplementation(async ({ data }: { data: object }) => data);
    await appService.savePublicPort({ id: "exposure-1", appId: "demo-app", port: 7883 });
    expect(dataAccessMocks.exposure.update.mock.lastCall?.[0].data).toMatchObject({ port: 7883, publicPort: 41_234 });
    vi.mocked(Math.random).mockRestore();
});

it("stores allowed addresses in the form the proxy and the firewall read, and refuses invalid traffic settings", async () => {
    dataAccessMocks.environmentFindFirst.mockResolvedValue({ id: "demo-environment", organizationId: "org-1" });
    dataAccessMocks.appCreate.mockResolvedValue(createApp());
    await appService.save(
        {
            name: "Demo",
            projectId: "demo-project",
            environmentId: "demo-environment",
            allowedAddresses: ["::ffff:203.0.113.7", "203.0.113.7/32", " ", "2001:DB8::/32"],
        },
        false,
    );
    expect(dataAccessMocks.appCreate.mock.lastCall?.[0].data.allowedAddresses).toEqual([
        "203.0.113.7",
        "2001:db8::/32",
    ]);

    await expect(appService.save({ id: "demo-app", allowedAddresses: ["office"] })).rejects.toThrow(
        "allowedAddresses: office is not an IPv4 or IPv6 address or range",
    );
    await expect(appService.save({ id: "demo-app", rateLimit: "CUSTOM" })).rejects.toThrow(
        "rateLimitAverage: Enter how many requests a visitor may send per second or minute.",
    );
    await expect(appService.save({ id: "demo-app", rateLimitConcurrent: 0 })).rejects.toThrow("rateLimitConcurrent:");
});

it("records each change to who reaches an App in its Compute's Security activity, naming fastploy.yaml when it made it", async () => {
    const before = { ...DEFAULT_TRAFFIC_SETTINGS, protection: "NONE" };
    dataAccessMocks.appFindUniqueOrThrow.mockResolvedValue({
        ...before,
        name: "web",
        allowedAddresses: ["203.0.113.7"],
        securityHeaders: true,
        environment: { computeId: "compute-1" },
    });

    await appService.recordAccessChanges("app-1", before, { type: "SYSTEM" }, "fastploy.yaml");
    expect(activityMocks.record.mock.calls.map(([entry]) => entry)).toEqual([
        {
            computeId: "compute-1",
            appId: "app-1",
            actor: { type: "SYSTEM" },
            action: "app.traffic.allowed-addresses",
            summary: "Let only 203.0.113.7 reach web, from fastploy.yaml",
            details: { from: [], to: ["203.0.113.7"], source: "fastploy.yaml" },
        },
        expect.objectContaining({
            action: "app.traffic.security-headers",
            summary: "Turned on security headers for web, from fastploy.yaml",
        }),
    ]);

    activityMocks.record.mockClear();
    const actor = { type: "USER" as const, userId: "user-1", email: "ada@example.com" };
    await appService.recordAccessChanges(
        "app-1",
        { ...before, allowedAddresses: ["203.0.113.7"], securityHeaders: true },
        actor,
    );
    expect(activityMocks.record).not.toHaveBeenCalled();
});

it("applies who reaches an App at once: the Servers' documents and a public database's port", async () => {
    const execution = vi.spyOn(appService, "getExtendedForExecution");
    execution.mockResolvedValueOnce(createTestApp({ publicDomain: "db.acme.fastploy.app" }));
    await appService.applyAccess("app-1");
    expect(execution).toHaveBeenCalledWith("app-1");
    expect(accessMocks.signal).toHaveBeenCalledWith("compute-1");
    expect(accessMocks.applyPublic).toHaveBeenCalledOnce();

    execution.mockResolvedValueOnce(createTestApp());
    accessMocks.signal.mockRejectedValueOnce(new Error("Compute Agent is offline."));
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    await expect(appService.applyAccess("app-1")).resolves.toBeUndefined();
    expect(warn).toHaveBeenCalledWith("[Access] Applying deferred", "app-1", "Compute Agent is offline.");
    warn.mockRestore();
    execution.mockRestore();
});

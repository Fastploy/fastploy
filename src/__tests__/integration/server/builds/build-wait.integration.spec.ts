vi.mock("@/server/compute/compute-setting.service", () => ({
    default: { getString: vi.fn(async (_compute: string, _name: string, fallback?: string) => fallback) },
}));
vi.mock("@/server/builds/registry.service", () => ({
    default: {
        holdsBuild: vi.fn(),
        copyImage: vi.fn(),
        takeTurn: vi.fn((_computeId: string, task: () => Promise<unknown>) => task()),
    },
}));
vi.mock("@/server/connections/zeeli-vault-link.service", () => ({
    default: { valuesForDeployment: vi.fn(async () => undefined) },
}));
vi.mock("@/server/deployments/deployment.service", () => ({
    default: { createDeployment: vi.fn() },
}));
vi.mock("@/server/signals/rollout.signal", () => ({ rolloutSignal: { publish: vi.fn(async () => undefined) } }));
vi.mock("@/server/deployments/deployment-logs.service", () => ({
    default: {
        setOwnerAppId: vi.fn(),
        catchErrosAndLog: vi.fn(async (_id: string, fn: () => Promise<unknown>) => fn()),
    },
    dlog: vi.fn(),
}));

import type { Environment } from "@prisma/client";
import { createTestApp } from "@/__tests__/app-test.utils";
import {
    createPrismaTestContext,
    createTestOrganizationAndCompute,
    createTestProjectAndEnvironment,
} from "@/__tests__/prisma-test.utils";
import appService from "@/server/apps/app.service";
import { appBuildConfigFingerprint } from "@/server/builds/app-build-config.utils";
import buildService from "@/server/builds/build.service";
import registryService from "@/server/builds/registry.service";
import appDeploymentService from "@/server/deployments/app-deployment.service";
import deploymentService from "@/server/deployments/deployment.service";
import deploymentCancelService from "@/server/deployments/deployment-cancel.service";
import { dlog } from "@/server/deployments/deployment-logs.service";
import type { AppExecutionModel } from "@/shared/model/app-extended.model";
import { DeploymentRetryingError } from "@/shared/model/service.exception.model";

const COMMIT = "a".repeat(40);
const DIGEST = `sha256:${"d".repeat(64)}`;
const BUILD_VARIABLES = { NEXT_PUBLIC_API_URL: "https://api" };
type BuildInternals = {
    queueBuild: (deploymentId: string) => Promise<[string, string, string, string | null, string]>;
};

describe("Deployments of the same commit and build inputs that start together build once", () => {
    const ctx = createPrismaTestContext("build-wait");
    const origin = { trigger: "push", triggeredBy: "Alex" } as const;
    let staging: AppExecutionModel;
    let production: AppExecutionModel;
    let fingerprint: string;
    let startBuild: ReturnType<typeof vi.spyOn>;

    const record = (id: string) => ctx.getDataAccess().client.appDeployment.findUniqueOrThrow({ where: { id } });
    /** Reserves a push's Deployment of the commit for `app`, as the GitHub webhook does. */
    async function reserve(app: AppExecutionModel) {
        const id = crypto.randomUUID();
        await appDeploymentService.reserve(app.id, id, false, origin, async () => app);
        return id;
    }
    const deploy = (app: AppExecutionModel, id: string) =>
        appService.buildAndDeploy(app.id, false, id, { gitCommitHash: COMMIT, gitCommitMessage: "fix" });
    /** Staging's Deployment, its build Job started. */
    async function stagingBuilding() {
        const id = await reserve(staging);
        await deploy(staging, id);
        expect(await record(id)).toMatchObject({ status: "BUILDING", buildJobName: `build-${id}` });
        return id;
    }
    /** Its build pushed an image, whose digest the queue recorded. */
    async function buildEnded(app: AppExecutionModel, id: string) {
        await ctx.getDataAccess().client.appDeployment.update({ where: { id }, data: { buildDigest: DIGEST } });
        await appService.completeBuild(app.id, id, `build-${id}`, COMMIT);
    }
    async function webApp(environment: Environment, compute: AppExecutionModel["environment"]["compute"]) {
        const project = await ctx.getDataAccess().client.project.findUniqueOrThrow({
            where: { id: environment.projectId },
        });
        const row = await ctx.getDataAccess().client.app.create({
            data: {
                name: "web",
                projectId: project.id,
                environmentId: environment.id,
                sourceType: "GITHUB",
                githubRepositoryId: "42",
            },
        });
        return createTestApp({
            ...row,
            project,
            environment: { ...environment, compute },
            variables: { ...BUILD_VARIABLES, DATABASE_URL: `postgres://${environment.name}` },
        });
    }

    beforeEach(async () => {
        vi.clearAllMocks();
        const { organization, compute } = await createTestOrganizationAndCompute("wait");
        const { project, environment } = await createTestProjectAndEnvironment("wait", organization.id, compute.id);
        const stagingEnvironment = await ctx.getDataAccess().client.environment.create({
            data: {
                id: crypto.randomUUID(),
                organizationId: organization.id,
                projectId: project.id,
                computeId: compute.id,
                name: "Staging",
                slug: "staging",
                type: "STAGING",
            },
        });
        production = await webApp(environment, compute);
        staging = await webApp(stagingEnvironment, compute);
        fingerprint = appBuildConfigFingerprint(staging, BUILD_VARIABLES);
        vi.mocked(registryService.holdsBuild).mockResolvedValue(true);
        // Starts the build as the real one does: the Job, then its name on the Deployment before the turn ends.
        startBuild = vi
            .spyOn(buildService as unknown as BuildInternals, "queueBuild")
            .mockImplementation(async (deploymentId) => {
                await ctx.getDataAccess().client.appDeployment.update({
                    where: { id: deploymentId },
                    data: {
                        buildJobName: `build-${deploymentId}`,
                        buildFingerprint: fingerprint,
                        buildWaitsForId: null,
                    },
                });
                return [`build-${deploymentId}`, COMMIT, "fix", null, fingerprint];
            });
    });

    it("leaves a build that ended while its Server was offline for the build runner to hand over again", async () => {
        const id = await stagingBuilding();
        vi.mocked(deploymentService.createDeployment).mockRejectedValueOnce(new Error("Compute Agent is offline."));

        // The build runner marks a build handled only once this answers, so it must fail while the Deployment waits.
        await expect(buildEnded(staging, id)).rejects.toBeInstanceOf(DeploymentRetryingError);
        expect(await record(id)).toMatchObject({ status: "BUILDING", failingSince: expect.any(Date) });

        await buildEnded(staging, id);
        expect(await record(id)).toMatchObject({ status: "DEPLOYING", failingSince: null });
    });

    it("waits for the other Environment's build without a Job of its own, then copies its image", async () => {
        const stagingId = await stagingBuilding();
        const productionId = await reserve(production);

        await deploy(production, productionId);

        expect(await record(productionId)).toMatchObject({
            status: "BUILDING",
            buildWaitsForId: stagingId,
            buildJobName: null,
        });
        expect(startBuild).toHaveBeenCalledTimes(1);
        expect(dlog).toHaveBeenCalledWith(
            productionId,
            "web in Staging is building aaaaaaa with the same build inputs. Waiting for that build instead of building again.",
        );

        await buildEnded(staging, stagingId);

        const resumed = await record(productionId);
        expect(resumed).toMatchObject({ status: "DEPLOYING", buildWaitsForId: null, buildFingerprint: fingerprint });
        expect(resumed.buildJobName).toMatch(/^b[0-9a-f]{12}$/);
        expect(registryService.copyImage).toHaveBeenCalledWith(
            production.environment.computeId,
            { appId: staging.id, digest: DIGEST },
            { appId: production.id, tag: resumed.buildJobName },
        );
        expect(startBuild).toHaveBeenCalledTimes(1);
        expect(resumed.buildDigest).toBe(DIGEST);
        expect(vi.mocked(deploymentService.createDeployment).mock.calls.map(([id, , digest]) => [id, digest])).toEqual([
            [stagingId, DIGEST],
            [productionId, DIGEST],
        ]);
    });

    it("starts one build when both Deployments start at once", async () => {
        const [stagingId, productionId] = await Promise.all([reserve(staging), reserve(production)]);

        await Promise.all([deploy(staging, stagingId), deploy(production, productionId)]);

        const deployments = [await record(stagingId), await record(productionId)];
        expect(startBuild).toHaveBeenCalledTimes(1);
        expect(deployments.filter(({ buildJobName }) => buildJobName !== null)).toHaveLength(1);
        expect(deployments.filter(({ buildWaitsForId }) => buildWaitsForId !== null)).toHaveLength(1);
    });

    it("builds itself once the build it waited for failed", async () => {
        const stagingId = await stagingBuilding();
        const productionId = await reserve(production);
        await deploy(production, productionId);

        await appService.failBuild(staging.id, stagingId, `build-${stagingId}`, "The build failed.");

        expect(await record(stagingId)).toMatchObject({ status: "ERROR", failedStage: "BUILD" });
        expect(await record(productionId)).toMatchObject({
            status: "BUILDING",
            buildWaitsForId: null,
            buildJobName: `build-${productionId}`,
        });
        expect(registryService.copyImage).not.toHaveBeenCalled();
    });

    it("cancels a waiting Deployment, which the build it waited for then leaves alone", async () => {
        const stagingId = await stagingBuilding();
        const productionId = await reserve(production);
        await deploy(production, productionId);

        await deploymentCancelService.cancel(production.id, productionId, "Ana");
        await buildEnded(staging, stagingId);

        expect(await record(productionId)).toMatchObject({ status: "CANCELLED", cancelledBy: "Ana" });
        expect(deploymentService.createDeployment).toHaveBeenCalledTimes(1);
        expect(registryService.copyImage).not.toHaveBeenCalled();
    });

    it("resumes, as the Compute's maintenance does, only waits whose build ended unseen", async () => {
        const stagingId = await stagingBuilding();
        const productionId = await reserve(production);
        await deploy(production, productionId);
        const ended = {
            app: { environment: { computeId: production.environment.computeId } },
            buildWaitsFor: { status: { notIn: ["PENDING", "BUILDING"] } },
        };

        await appService.resumeBuildWaiters(ended);
        expect(await record(productionId)).toMatchObject({ status: "BUILDING", buildWaitsForId: stagingId });

        // Cancelled before its build pushed an image: there is nothing to copy.
        await appDeploymentService.markCancelled(staging.id, stagingId, "Ana", ["BUILDING"]);
        vi.mocked(registryService.holdsBuild).mockResolvedValue(false);
        await appService.resumeBuildWaiters(ended);

        expect(await record(productionId)).toMatchObject({
            status: "BUILDING",
            buildWaitsForId: null,
            buildJobName: `build-${productionId}`,
        });
    });
});

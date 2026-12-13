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
vi.mock("@/server/deployments/deployment-logs.service", () => ({ dlog: vi.fn() }));

import { createHash } from "node:crypto";
import type { Environment } from "@prisma/client";
import { createTestApp } from "@/__tests__/app-test.utils";
import {
    createPrismaTestContext,
    createTestOrganizationAndCompute,
    createTestProjectAndEnvironment,
} from "@/__tests__/prisma-test.utils";
import { appBuildConfigFingerprint } from "@/server/builds/app-build-config.utils";
import buildService from "@/server/builds/build.service";
import registryService from "@/server/builds/registry.service";
import type { AppExecutionModel } from "@/shared/model/app-extended.model";

const COMMIT = "a".repeat(40);
const digestOf = (buildName: string) => `sha256:${createHash("sha256").update(buildName).digest("hex")}`;
type BuildInternals = { queueBuild: () => Promise<[string, string, string, string | null, string]> };

describe("reusing a build's image after its Job expired", () => {
    const ctx = createPrismaTestContext("build-reuse");
    let app: AppExecutionModel;
    let fingerprint: string;
    let sequence = 0;

    const deployment = (data: { buildJobName: string; status: string } & Record<string, unknown>) =>
        ctx.getDataAccess().client.appDeployment.create({
            data: {
                id: `deployment-${++sequence}`,
                appId: app.id,
                encryptedApp: "unused",
                forceBuild: false,
                trigger: "deploy",
                gitCommitHash: COMMIT,
                buildDigest: digestOf(data.buildJobName),
                buildFingerprint: fingerprint,
                ...data,
            },
        });
    const deploy = (variables: Record<string, string> = app.variables) =>
        buildService.buildApp("new-deployment", { ...app, variables }, false, {
            gitCommitHash: COMMIT,
            gitCommitMessage: "fix",
            pin: async () => undefined,
        });

    beforeEach(async () => {
        vi.clearAllMocks();
        const { organization, compute } = await createTestOrganizationAndCompute("reuse");
        const { project, environment } = await createTestProjectAndEnvironment("reuse", organization.id, compute.id);
        const row = await ctx.getDataAccess().client.app.create({
            data: { name: "web", projectId: project.id, environmentId: environment.id, sourceType: "GITHUB" },
        });
        app = createTestApp({
            ...row,
            project,
            environment: { ...environment, compute },
            variables: { NEXT_PUBLIC_API_URL: "https://api", DATABASE_URL: "postgres://one" },
        });
        fingerprint = appBuildConfigFingerprint(app, { NEXT_PUBLIC_API_URL: "https://api" });
        vi.mocked(registryService.holdsBuild).mockResolvedValue(true);
        vi.spyOn(buildService as unknown as BuildInternals, "queueBuild").mockResolvedValue([
            "build-new",
            COMMIT,
            "fix",
            null,
            fingerprint,
        ]);
    });

    it("runs the newest finished build of the commit and fingerprint, whatever runtime variables changed", async () => {
        await deployment({ buildJobName: "build-old", status: "APPLIED" });
        await deployment({ buildJobName: "build-rolled-out", status: "SUPERSEDED" });
        // A build still running, and one that failed, have no image to run.
        await deployment({ buildJobName: "build-failed", status: "ERROR", failedStage: "BUILD" });
        await deployment({ buildJobName: "build-running", status: "BUILDING" });

        const result = await deploy({ ...app.variables, DATABASE_URL: "postgres://two" });

        expect(result).toEqual(["build-rolled-out", COMMIT, "fix", digestOf("build-rolled-out"), fingerprint, true]);
        expect(registryService.holdsBuild).toHaveBeenCalledWith(app.environment.computeId, app.id, {
            tag: "build-rolled-out",
            digest: digestOf("build-rolled-out"),
        });
    });

    it("reuses a build whose rollout failed, since its image was built", async () => {
        await deployment({ buildJobName: "build-rollout-failed", status: "ERROR", failedStage: "ROLLOUT" });
        expect((await deploy())[0]).toBe("build-rollout-failed");
    });

    it("builds when nothing recorded which image an earlier build pushed", async () => {
        await deployment({ buildJobName: "build-unrecorded", status: "APPLIED", buildDigest: null });
        expect((await deploy())[0]).toBe("build-new");
    });

    it("builds when a build variable changed, another commit was built, or the image is gone", async () => {
        await deployment({ buildJobName: "build-other-commit", status: "APPLIED", gitCommitHash: "b".repeat(40) });
        await deployment({ buildJobName: "build-other-fingerprint", status: "APPLIED", buildFingerprint: "other" });
        expect((await deploy())[0]).toBe("build-new");

        await deployment({ buildJobName: "build-old", status: "APPLIED" });
        expect((await deploy({ ...app.variables, NEXT_PUBLIC_API_URL: "https://b" }))[0]).toBe("build-new");

        vi.mocked(registryService.holdsBuild).mockResolvedValue(false);
        expect((await deploy())[0]).toBe("build-new");
    });
});

describe("reusing an image another App of the Organization built", () => {
    const ctx = createPrismaTestContext("build-reuse-across-apps");
    const BUILD_VARIABLES = { NEXT_PUBLIC_API_URL: "https://api" };
    let staging: AppExecutionModel;
    let production: AppExecutionModel;
    let fingerprint: string;
    type Project = AppExecutionModel["project"];
    type Compute = AppExecutionModel["environment"]["compute"];

    async function environmentFor(project: Project, compute: Compute, name: string) {
        return ctx.getDataAccess().client.environment.create({
            data: {
                id: crypto.randomUUID(),
                organizationId: project.organizationId,
                projectId: project.id,
                computeId: compute.id,
                name,
                slug: name.toLowerCase(),
                type: "STAGING",
            },
        });
    }
    /** An App that builds GitHub repository 42 in this Environment, with its own database address. */
    async function webApp(project: Project, environment: Environment, compute: Compute) {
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
    /** A finished build of the commit by `app`. */
    async function builtBy(app: AppExecutionModel, buildJobName: string) {
        await ctx.getDataAccess().client.appDeployment.create({
            data: {
                id: crypto.randomUUID(),
                appId: app.id,
                encryptedApp: "unused",
                forceBuild: false,
                trigger: "deploy",
                status: "APPLIED",
                gitCommitHash: COMMIT,
                buildFingerprint: fingerprint,
                buildJobName,
                buildDigest: digestOf(buildJobName),
            },
        });
    }
    /** Deploys the commit to Production, as `fastploy promote` does with the commit Staging ran. */
    async function promote(variables = production.variables, forceBuild = false) {
        const id = crypto.randomUUID();
        await ctx.getDataAccess().client.appDeployment.create({
            data: { id, appId: production.id, encryptedApp: "unused", forceBuild, trigger: "file", status: "BUILDING" },
        });
        const result = await buildService.buildApp(id, { ...production, variables }, forceBuild, {
            gitCommitHash: COMMIT,
            gitCommitMessage: "fix",
            pin: async () => undefined,
        });
        const recorded = await ctx.getDataAccess().client.appDeployment.findUniqueOrThrow({ where: { id } });
        return { result, recorded };
    }

    beforeEach(async () => {
        vi.clearAllMocks();
        const { organization, compute } = await createTestOrganizationAndCompute("promote");
        const { project, environment } = await createTestProjectAndEnvironment("promote", organization.id, compute.id);
        production = await webApp(project, environment, compute);
        staging = await webApp(project, await environmentFor(project, compute, "Staging"), compute);
        fingerprint = appBuildConfigFingerprint(staging, BUILD_VARIABLES);
        vi.mocked(registryService.holdsBuild).mockResolvedValue(true);
        vi.spyOn(buildService as unknown as BuildInternals, "queueBuild").mockResolvedValue([
            "build-new",
            COMMIT,
            "fix",
            null,
            fingerprint,
        ]);
    });

    it("promoting copies Staging's image when the build variables match, whatever runtime variables differ", async () => {
        await builtBy(staging, "build-staging");

        const { result, recorded } = await promote();

        const [buildName, , , image, recordedFingerprint] = result;
        expect(buildName).toMatch(/^b[0-9a-f]{12}$/);
        expect([image, recordedFingerprint]).toEqual([digestOf("build-staging"), fingerprint]);
        expect(registryService.copyImage).toHaveBeenCalledWith(
            production.environment.computeId,
            { appId: staging.id, digest: digestOf("build-staging") },
            { appId: production.id, tag: buildName },
        );
        // Recorded on the Deployment, so registry cleanup keeps the copy as Production's own image.
        expect(recorded).toMatchObject({
            buildJobName: buildName,
            buildDigest: digestOf("build-staging"),
            buildFingerprint: fingerprint,
        });
        // And marked as an earlier build's image, so its history shows no build it did not run.
        expect(recorded?.imageReusedAt).toBeInstanceOf(Date);
    });

    it("promoting builds when a build variable differs", async () => {
        await builtBy(staging, "build-staging");

        const { result } = await promote({ ...production.variables, NEXT_PUBLIC_API_URL: "https://production" });

        expect(result[0]).toBe("build-new");
        expect(registryService.copyImage).not.toHaveBeenCalled();
    });

    it("never copies another Organization's or another Compute's image, for a forced build, or once it is gone", async () => {
        const { computeId, compute } = production.environment;
        // Another Organization's App, even with an Environment on this Compute.
        const other = await createTestOrganizationAndCompute("other");
        const foreign = await createTestProjectAndEnvironment("other", other.organization.id, computeId);
        await builtBy(await webApp(foreign.project, foreign.environment, compute), "build-foreign");
        // The same Organization's App on another Compute, whose registry has its own images.
        const elsewhere = await ctx.getDataAccess().client.compute.create({
            data: { organizationId: production.project.organizationId, name: "Elsewhere", status: "READY" },
        });
        const elsewhereEnvironment = await environmentFor(production.project, elsewhere, "Elsewhere");
        await builtBy(await webApp(production.project, elsewhereEnvironment, elsewhere), "build-elsewhere");

        expect((await promote()).result[0]).toBe("build-new");

        await builtBy(staging, "build-staging");
        expect((await promote(production.variables, true)).result[0]).toBe("build-new");
        vi.mocked(registryService.holdsBuild).mockResolvedValue(false);
        expect((await promote()).result[0]).toBe("build-new");
        expect(registryService.copyImage).not.toHaveBeenCalled();
    });
});

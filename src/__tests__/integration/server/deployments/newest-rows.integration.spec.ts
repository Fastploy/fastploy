import {
    createPrismaTestContext,
    createTestOrganizationAndCompute,
    createTestProjectAndEnvironment,
} from "@/__tests__/prisma-test.utils";
import appService from "@/server/apps/app.service";
import templateStatsService, { MIN_TEMPLATE_DEPLOYS } from "@/server/apps/template-stats.service";
import { lastDeliveredIds, newestDeployments } from "@/server/deployments/newest-deployment.utils";
import environmentService from "@/server/projects/environment.service";
import { newestRolloutIds } from "@/server/runtime/newest-rollout.utils";

/** The rows PostgreSQL picks for each App, whose whole history no read may fetch. */
describe("the newest Deployment and rollout of each App", () => {
    const ctx = createPrismaTestContext("newest-rows");
    const db = () => ctx.getDataAccess().client;

    async function seed() {
        const { organization, compute } = await createTestOrganizationAndCompute("newest-rows");
        const { project, environment } = await createTestProjectAndEnvironment(
            "newest-rows",
            organization.id,
            compute.id,
        );
        const app = async (name: string, data: { templateName?: string; previewSourceAppId?: string } = {}) =>
            (await db().app.create({ data: { name, projectId: project.id, environmentId: environment.id, ...data } }))
                .id;
        return { organization, compute, project, environment, app };
    }

    /** Older first, so each has a higher sequence than the one before it. */
    async function deploy(appId: string, ...statuses: string[]) {
        const ids: string[] = [];
        for (const status of statuses) {
            const id = crypto.randomUUID();
            await db().appDeployment.create({
                data: { id, appId, status, gitCommitHash: `${status}-commit`, forceBuild: false, trigger: "deploy" },
            });
            ids.push(id);
        }
        return ids;
    }

    /** A stack deployment in `status` that reserved the Deployment `deploymentId` for the App. */
    async function reserve(
        seeded: Awaited<ReturnType<typeof seed>>,
        appId: string,
        deploymentId: string,
        status: string,
    ) {
        const stack = await db().stack.create({
            data: {
                name: `stack-${deploymentId}`,
                organizationId: seeded.organization.id,
                projectId: seeded.project.id,
                environmentId: seeded.environment.id,
            },
        });
        const draft = await db().stackDraft.create({
            data: {
                stackId: stack.id,
                issuesJson: [],
                encryptedSourceYaml: "",
                encryptedEnvFile: "",
                encryptedSpec: "",
                sourceContentHash: "",
            },
        });
        const release = await db().stackRelease.create({
            data: {
                stackId: stack.id,
                draftId: draft.id,
                version: 1,
                encryptedSourceYaml: "",
                encryptedEnvFile: "",
                encryptedSpec: "",
                sourceContentHash: "",
            },
        });
        const member = await db().stackMember.create({ data: { stackId: stack.id, serviceName: "web", appId } });
        await db().stackDeployment.create({
            data: {
                stackId: stack.id,
                releaseId: release.id,
                status,
                apps: { create: { stackMemberId: member.id, appId, deploymentId } },
            },
        });
    }

    it("finds each App's newest Deployment of any status, in one statement", async () => {
        const { app } = await seed();
        const [web, api, empty, other] = [await app("web"), await app("api"), await app("empty"), await app("other")];
        await deploy(web, "APPLIED", "ERROR");
        await deploy(api, "ERROR", "APPLIED");
        await deploy(other, "APPLIED");

        const { result, queries } = await ctx.recordQueries(() => newestDeployments([web, api, empty]));
        expect(queries).toHaveLength(1);
        expect(result).toEqual(
            new Map([
                [web, { appId: web, status: "ERROR", gitCommitHash: "ERROR-commit" }],
                [api, { appId: api, status: "APPLIED", gitCommitHash: "APPLIED-commit" }],
            ]),
        );
        expect(await newestDeployments([])).toEqual(new Map());
    });

    it("takes as delivered what runs or is about to, but no reservation of a failed stack deployment", async () => {
        const seeded = await seed();
        const { app } = seeded;
        const live = await app("live");
        const [, running = ""] = await deploy(live, "SUPERSEDED", "APPLIED", "ERROR", "CANCELLED");
        const building = await app("building");
        const [, next = ""] = await deploy(building, "APPLIED", "BUILDING");
        const failed = await app("failed-reservation");
        const [before = "", reserved = ""] = await deploy(failed, "APPLIED", "PENDING");
        await reserve(seeded, failed, reserved, "ERROR");
        const open = await app("open-reservation");
        const [, waiting = ""] = await deploy(open, "APPLIED", "PENDING");
        await reserve(seeded, open, waiting, "DEPLOYING");
        // It rolled out before the stack deployment failed at another App, so it is what the App runs.
        const delivered = await app("delivered-reservation");
        const [, rolledOut = ""] = await deploy(delivered, "SUPERSEDED", "APPLIED");
        await reserve(seeded, delivered, rolledOut, "ERROR");
        const never = await app("never");
        await deploy(never, "ERROR");

        const ids = await lastDeliveredIds([live, building, failed, open, delivered, never]);
        expect(ids.toSorted()).toEqual([running, next, before, waiting, rolledOut].toSorted());
        expect(await lastDeliveredIds([])).toEqual([]);
    });

    it("finds the rollout each App serves or runs, whichever ended or failed after it", async () => {
        const { app } = await seed();
        const [web, empty] = [await app("web"), await app("empty")];
        const at = (minutes: number) => new Date(Date.UTC(2026, 0, 1, 0, minutes));
        const rollout = async (startedAt: Date, acceptedAt: Date | null, endedAt: Date | null) => {
            const [deploymentId = ""] = await deploy(web, "SUPERSEDED");
            const { id } = await db().rollout.create({
                data: {
                    appId: web,
                    deploymentId,
                    strategy: "ROLLING",
                    replicas: 1,
                    drainSeconds: 5,
                    minReadySeconds: 5,
                    progressDeadlineSeconds: 60,
                    startedAt,
                    acceptedAt,
                    endedAt,
                },
            });
            return id;
        };
        const newest = async (choice: Parameters<typeof newestRolloutIds>[2]) =>
            newestRolloutIds(db(), [web, empty], choice);
        await rollout(at(0), at(1), at(1));
        const acceptedLate = await rollout(at(2), at(9), at(9));
        const startedLate = await rollout(at(3), at(4), at(4));
        const failed = await rollout(at(5), null, at(6));
        expect(await newest("accepted")).toEqual([acceptedLate]);
        expect(await newest("acceptedStart")).toEqual([startedLate]);
        expect(await newest("running")).toEqual([startedLate]);
        const open = await rollout(at(7), null, null);
        expect(await newest("running")).toEqual([open]);
        expect(await newest("accepted")).not.toContain(failed);
        expect(await newestRolloutIds(db(), [], "running")).toEqual([]);
    });

    it("reads the Apps of one Environment, and counts those of every Environment", async () => {
        const { organization, compute, project, environment, app } = await seed();
        const staging = await db().environment.create({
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
        await app("web");
        await app("api");
        await db().app.create({ data: { name: "web", projectId: project.id, environmentId: staging.id } });

        const names = async (environmentId?: string) =>
            (await appService.getAllAppsByProjectID(project.id, environmentId)).map(({ name }) => name);
        expect(await names(environment.id)).toEqual(["api", "web"]);
        expect(await names(staging.id)).toEqual(["web"]);
        expect(await names()).toHaveLength(3);
        const counted = await environmentService.getAllForProjectWithAppCounts(organization.id, project.id);
        expect(Object.fromEntries(counted.map(({ slug, appCount }) => [slug, appCount]))).toEqual({
            production: 2,
            staging: 1,
        });
    });

    it("counts each template App's first finished Deployment across the platform, counts only", async () => {
        const { app } = await seed();
        const source = await app("source");
        for (let index = 0; index < MIN_TEMPLATE_DEPLOYS; index += 1) {
            const statuses = index === 0 ? ["CANCELLED", "ERROR", "APPLIED"] : ["APPLIED", "ERROR"];
            await deploy(await app(`pg-${index}`, { templateName: "PostgreSQL" }), ...statuses);
        }
        await app("pg-never-deployed", { templateName: "PostgreSQL" });
        await deploy(await app("pg-preview", { templateName: "PostgreSQL", previewSourceAppId: source }), "ERROR");
        await deploy(await app("redis", { templateName: "Redis" }), "APPLIED");
        const option = (name: string) => ({
            name,
            description: "",
            versions: [],
            size: { cpuReservation: null, memoryReservation: null, volumeSize: 2_048 },
            minimumVolumeSize: 1_024,
        });

        const { result, queries } = await ctx.recordQueries(() =>
            templateStatsService.withStats([option("PostgreSQL"), option("Redis")]),
        );
        expect(queries).toHaveLength(1);
        expect(result).toEqual([
            { ...option("PostgreSQL"), stats: { deploys: MIN_TEMPLATE_DEPLOYS, successRate: 0.9 } },
            option("Redis"),
        ]);
    });
});

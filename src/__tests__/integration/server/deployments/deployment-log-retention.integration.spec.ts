import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import { mockPathUtilsForTests } from "@/__tests__/path-test.utils";
import {
    createPrismaTestContext,
    createTestOrganizationAndCompute,
    createTestProjectAndEnvironment,
} from "@/__tests__/prisma-test.utils";
import deploymentLogService from "@/server/deployments/deployment-logs.service";
import { PathUtils } from "@/server/utils/path.utils";

mockPathUtilsForTests();

const DAY_MS = 24 * 60 * 60 * 1000;

describe("Deployment log retention", () => {
    const ctx = createPrismaTestContext("deployment-log-retention");

    afterAll(() => fs.rm(PathUtils.deploymentLogsPath, { recursive: true, force: true }));

    async function createApp(name: string) {
        const { organization, compute } = await createTestOrganizationAndCompute(name);
        const { project, environment } = await createTestProjectAndEnvironment(name, organization.id, compute.id);
        return ctx.getDataAccess().client.app.create({
            data: { name, projectId: project.id, environmentId: environment.id, sourceType: "CONTAINER" },
        });
    }

    /** One after another, so each gets the next sequence; each with its log and owner file. */
    async function deploy(
        appId: string,
        count: number,
        changes: Record<number, { status?: string; createdAt?: Date; encryptedApp?: string }> = {},
    ) {
        const ids: string[] = [];
        for (let index = 0; index < count; index++) {
            const id = randomUUID();
            await ctx.getDataAccess().client.appDeployment.create({
                data: {
                    id,
                    appId,
                    forceBuild: false,
                    trigger: "deploy",
                    status: "SUPERSEDED",
                    createdAt: new Date(Date.now() - 60 * DAY_MS),
                    ...changes[index],
                },
            });
            await deploymentLogService.setOwnerAppId(id, appId);
            await deploymentLogService.writeLogs(id, `deployment ${index}`);
            ids.push(id);
        }
        return ids;
    }

    const hasLog = (id: string) =>
        Promise.all([
            fs.access(PathUtils.appDeploymentLogFile(id)).then(
                () => true,
                () => false,
            ),
            fs.access(PathUtils.appDeploymentLogOwnerFile(id)).then(
                () => true,
                () => false,
            ),
        ]).then(([log, owner]) => log && owner);

    it("keeps each App's latest 30 logs, the last 30 days', and those of running or reachable Deployments", async () => {
        const app = await createApp("busy");
        const other = await createApp("quiet");
        const ids = await deploy(app.id, 35, {
            // Replaced long ago: it stays APPLIED, without its settings. The one that runs keeps its own.
            0: { status: "APPLIED" },
            1: { status: "APPLIED", encryptedApp: "settings" },
            2: { createdAt: new Date(Date.now() - 29 * DAY_MS) },
            4: { status: "ERROR" },
        });
        const [otherId] = await deploy(other.id, 1);

        await deploymentLogService.deleteLogsPastRetention();

        const kept = await Promise.all(ids.map(hasLog));
        expect(kept.slice(0, 5)).toEqual([false, true, true, false, false]);
        expect(kept.slice(5)).toEqual(Array(30).fill(true));
        expect(await hasLog(otherId as string)).toBe(true);
        await expect(deploymentLogService.appOfPrunedLog(ids[3] as string)).resolves.toBe(app.id);
        await expect(deploymentLogService.appOfPrunedLog(ids[5] as string)).resolves.toBeUndefined();
        await expect(deploymentLogService.getLogsById(ids[4] as string)).resolves.toBe(
            "This Deployment's log is no longer kept.",
        );
    });
});

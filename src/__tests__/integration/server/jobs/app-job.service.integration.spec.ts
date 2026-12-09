import {
    createPrismaTestContext,
    createTestOrganizationAndCompute,
    createTestProjectAndEnvironment,
} from "@/__tests__/prisma-test.utils";
import appJobService from "@/server/jobs/app-job.service";

const job = {
    name: "Nightly cleanup",
    schedule: "0 3 * * *",
    command: "node cleanup.js",
    enabled: true,
    timeoutMinutes: 30,
};

describe("app-job.service persistence", () => {
    const ctx = createPrismaTestContext("app-job-service");

    async function createApp(name: string, data: { appType?: string; previewSourceAppId?: string } = {}) {
        const { organization, compute } = await createTestOrganizationAndCompute(name);
        const { project, environment } = await createTestProjectAndEnvironment(name, organization.id, compute.id);
        return ctx.getDataAccess().client.app.create({
            data: { name, projectId: project.id, environmentId: environment.id, ...data },
        });
    }

    it("stores an App's cron jobs under unique names, and removes them with the App", async () => {
        const web = await createApp("web");
        const worker = await createApp("worker");

        const saved = await appJobService.save(web.id, job);
        await appJobService.save(web.id, { ...job, name: "Hourly sync", schedule: "15 * * * *" });
        await appJobService.save(worker.id, job);
        await expect(appJobService.save(web.id, { ...job, command: "other" })).rejects.toThrow(
            "This App already has a cron job with this name.",
        );

        const view = await appJobService.getView(web.id, new Date("2026-09-24T02:00:00Z"));
        expect(view.cronJobs.map(({ name, nextRunAt }) => [name, nextRunAt])).toEqual([
            ["Hourly sync", new Date("2026-09-24T02:15:00Z")],
            ["Nightly cleanup", new Date("2026-09-24T03:00:00Z")],
        ]);
        expect(saved).toMatchObject({ name: "Nightly cleanup", schedule: "0 3 * * *" });

        await ctx.getDataAccess().client.app.delete({ where: { id: web.id } });
        expect(await ctx.getDataAccess().client.appCronJob.count({ where: { appId: web.id } })).toBe(0);
        expect(await ctx.getDataAccess().client.appCronJob.count({ where: { appId: worker.id } })).toBe(1);
    });

    it("changes only the App's own cron jobs", async () => {
        const web = await createApp("web");
        const worker = await createApp("worker");
        const other = await appJobService.save(worker.id, job);
        const own = await appJobService.save(web.id, job);

        await expect(appJobService.save(web.id, { ...job, id: other.id, name: "Stolen" })).rejects.toThrow(
            "This cron job no longer exists.",
        );
        await expect(appJobService.delete(web.id, other.id)).rejects.toThrow("This cron job no longer exists.");

        await appJobService.setEnabled(web.id, own.id, false);
        const stored = await ctx.getDataAccess().client.appCronJob.findUniqueOrThrow({ where: { id: own.id } });
        expect(stored.enabled).toBe(false);

        await appJobService.delete(web.id, own.id);
        expect(await ctx.getDataAccess().client.appCronJob.findMany({ select: { id: true } })).toEqual([
            { id: other.id },
        ]);
    });

    it("keeps cron jobs away from databases and previews", async () => {
        const database = await createApp("db", { appType: "POSTGRES" });
        const source = await createApp("source");
        const preview = await ctx.getDataAccess().client.app.create({
            data: {
                name: "source · PR #1",
                projectId: source.projectId,
                environmentId: source.environmentId,
                previewSourceAppId: source.id,
                previewPullRequest: 1,
            },
        });

        await expect(appJobService.save(database.id, job)).rejects.toThrow("Databases do not run jobs");
        await expect(appJobService.save(preview.id, job)).rejects.toThrow("Previews do not run cron jobs");
        expect(await ctx.getDataAccess().client.appCronJob.count()).toBe(0);
    });
});

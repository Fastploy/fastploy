// The Apps' own deletion and the files on the control plane are what these mocks stand in for; the Projects, their
// Apps and the order they go in are real rows.
const cluster = vi.hoisted(() => ({
    deleteApp: vi.fn(),
    scheduleJob: vi.fn(),
}));

vi.mock("@/server/apps/app.service", () => ({ default: { deleteById: cluster.deleteApp } }));
vi.mock("@/server/apps/connection-pooler.service", () => ({ default: { remove: vi.fn() } }));
vi.mock("@/server/apps/app-logs.service", () => ({ default: { deleteLogsForMissingApps: vi.fn() } }));
vi.mock("@/server/deployments/deployment-logs.service", () => ({
    default: { deleteLogsForMissingApps: vi.fn(), deleteLogsPastRetention: vi.fn(async () => undefined) },
}));
vi.mock("@/worker/jobs/schedule.service", () => ({ default: { scheduleJob: cluster.scheduleJob } }));

import {
    createPrismaTestContext,
    createTestOrganizationAndCompute,
    createTestProjectAndEnvironment,
} from "@/__tests__/prisma-test.utils";
import dataAccess from "@/server/adapters/db.client";
import projectService from "@/server/projects/project.service";
import { projectDeletionProgress } from "@/server/projects/project-deletion.utils";
import { appDeletionSignal } from "@/server/signals/app-deletion.signal";
import { closeListenConnection } from "@/server/signals/notify";
import appDeletionReconcilerService from "@/worker/jobs/app-deletion-reconciler.service";

describe("Project deletion", () => {
    const ctx = createPrismaTestContext("project-deletion");

    beforeEach(() => {
        vi.clearAllMocks();
        cluster.deleteApp.mockImplementation((id: string) => dataAccess.client.app.delete({ where: { id } }));
    });

    async function projectWithApps(names: string[]) {
        const { organization, compute } = await createTestOrganizationAndCompute("project-deletion");
        const { project, environment } = await createTestProjectAndEnvironment(
            "project-deletion",
            organization.id,
            compute.id,
        );
        const client = ctx.getDataAccess().client;
        await client.environment.update({ where: { id: environment.id }, data: { protected: false } });
        const apps = [];
        for (const name of names) {
            apps.push(
                await client.app.create({ data: { name, projectId: project.id, environmentId: environment.id } }),
            );
        }
        return { organizationId: organization.id, project, environment, apps };
    }

    async function progressOf(organizationId: string) {
        const [project] = await projectService.getAll(organizationId);
        return project ? projectDeletionProgress(project) : undefined;
    }

    it("counts the Apps a deletion started with against those still there, and why one is stuck", async () => {
        const { organizationId, project, apps } = await projectWithApps(["web", "api", "db"]);
        const client = ctx.getDataAccess().client;

        await projectService.deleteById(organizationId, project.id, project.name);

        expect(await client.project.findUniqueOrThrow({ where: { id: project.id } })).toMatchObject({
            deletionAppCount: 3,
            deletionError: null,
        });
        expect(await progressOf(organizationId)).toEqual({
            total: 3,
            deleted: 0,
            error: null,
            stopped: false,
            lastBackupFailed: false,
        });

        await client.app.delete({ where: { id: apps[0].id } });
        await client.app.update({
            where: { id: apps[1].id },
            data: { deletionStatus: "FAILED", deletionAttempts: 5, deletionError: "Detach the shared Volume." },
        });
        expect(await progressOf(organizationId)).toEqual({
            total: 3,
            deleted: 1,
            error: "Detach the shared Volume.",
            stopped: true,
            lastBackupFailed: false,
        });

        // Asking again restarts the stuck App and keeps counting from the first request.
        await projectService.deleteById(organizationId, project.id, project.name);
        expect(await client.app.findUniqueOrThrow({ where: { id: apps[1].id } })).toMatchObject({
            deletionStatus: "PENDING",
            deletionAttempts: 0,
            deletionError: null,
        });
        expect(await progressOf(organizationId)).toEqual({
            total: 3,
            deleted: 1,
            error: null,
            stopped: false,
            lastBackupFailed: false,
        });
    });

    it("frees a Project's name and an Environment's slug for new ones as soon as their deletion starts", async () => {
        const { organizationId, project, environment } = await projectWithApps(["web"]);
        const client = ctx.getDataAccess().client;
        const twin = { name: project.name, organizationId };
        await expect(client.project.create({ data: twin })).rejects.toMatchObject({ code: "P2002" });

        await projectService.deleteById(organizationId, project.id, project.name);
        const created = await client.project.create({ data: twin });
        await expect(client.project.create({ data: twin })).rejects.toMatchObject({ code: "P2002" });

        const { id: _id, createdAt: _createdAt, updatedAt: _updatedAt, ...rest } = environment;
        const sibling = { ...rest, projectId: created.id, deletionRequestedAt: null };
        await client.environment.create({ data: { ...sibling, id: crypto.randomUUID() } });
        await expect(
            client.environment.create({ data: { ...sibling, id: crypto.randomUUID() } }),
        ).rejects.toMatchObject({ code: "P2002" });
        await client.environment.updateMany({
            where: { projectId: created.id },
            data: { deletionRequestedAt: new Date() },
        });
        await expect(
            client.environment.create({ data: { ...sibling, id: crypto.randomUUID() } }),
        ).resolves.toBeDefined();
    });

    it("signals the worker, whose reconciler deletes every App at once and then the Project", async () => {
        appDeletionReconcilerService.configure();
        await vi.waitFor(() => expect(cluster.scheduleJob).toHaveBeenCalled());
        // The worker listens for the signal, as it does in production.
        const stopListening = await appDeletionSignal.listen(() => appDeletionReconcilerService.reconcile());
        onTestFinished(async () => {
            await stopListening();
            await closeListenConnection();
        });
        const { organizationId, project, apps } = await projectWithApps(["web", "api", "db"]);

        await projectService.deleteById(organizationId, project.id, project.name);

        // No minute passes and nobody calls the reconciler: the signal alone finishes the Project.
        await vi.waitFor(
            async () => expect(await ctx.getDataAccess().client.project.count({ where: { id: project.id } })).toBe(0),
            { timeout: 15_000, interval: 100 },
        );
        expect(cluster.deleteApp.mock.calls.map(([id]) => id).sort()).toEqual(apps.map(({ id }) => id).sort());
    });
});

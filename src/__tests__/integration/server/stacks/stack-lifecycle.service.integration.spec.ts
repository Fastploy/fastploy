import { randomUUID } from "node:crypto";

const lifecycleMocks = vi.hoisted(() => ({
    stopApp: vi.fn(),
    startApp: vi.fn(),
    restartApp: vi.fn(),
    deleteById: vi.fn(),
    publishNet: vi.fn(),
}));

vi.mock("@/server/deployments/deployment.service", () => ({
    default: {
        validateDeployment: vi.fn(),
        stopApp: lifecycleMocks.stopApp,
        startApp: lifecycleMocks.startApp,
        restartApp: lifecycleMocks.restartApp,
    },
}));
vi.mock("@/server/apps/app-deletion.service", () => ({
    default: { deleteById: lifecycleMocks.deleteById },
}));
vi.mock("@/server/runtime/net-config.service", () => ({
    default: { publishForEnvironment: lifecycleMocks.publishNet },
}));
vi.mock("@/worker/jobs/stack-deployment-runner.service", () => ({
    default: { run: vi.fn(), reconcile: vi.fn() },
}));

import {
    createPrismaTestContext,
    createTestOrganizationAndCompute,
    createTestProjectAndEnvironment,
} from "@/__tests__/prisma-test.utils";
import { listenAsTheWorker } from "@/__tests__/worker-test.utils";
import stackService from "@/server/stacks/stack.service";
import stackLifecycleService from "@/server/stacks/stack-lifecycle.service";

// Each operation runs in the background; on a busy machine it takes longer than waitFor's default second.
const settled = { timeout: 10_000 };
describe("stack lifecycle integration", () => {
    const ctx = createPrismaTestContext("stack-lifecycle");
    // The worker claims and runs each operation a request queues.
    listenAsTheWorker();

    beforeEach(() => {
        vi.clearAllMocks();
    });

    it("runs durable stop, start, restart, and delete operations in dependency order", async () => {
        const { organization, compute } = await createTestOrganizationAndCompute("stack-lifecycle");
        const { project, environment } = await createTestProjectAndEnvironment(
            "stack-lifecycle",
            organization.id,
            compute.id,
        );
        const saved = await stackService.importCompose(
            organization.id,
            {
                projectId: project.id,
                environmentId: environment.id,
                name: "platform",
                envFile: "",
                source: {
                    sourceType: "INLINE",
                    sourceYaml: `services:
  web:
    image: nginx:1.29-alpine
    depends_on: [api]
  api:
    image: acme/whoami:v1.11.0
    depends_on: [db]
  db:
    image: postgres:18-alpine
`,
                },
            },
            randomUUID(),
        );
        const deployment = await stackService.createReleaseAndDeploy(organization.id, saved.stackId);
        await ctx.getDataAccess().client.$transaction([
            ctx.getDataAccess().client.stackDeployment.update({
                where: { id: deployment.id },
                data: { status: "DEPLOYED" },
            }),
            ctx.getDataAccess().client.stackDeploymentApp.updateMany({
                where: { stackDeploymentId: deployment.id },
                data: { status: "DEPLOYED" },
            }),
            ctx.getDataAccess().client.stack.update({
                where: { id: saved.stackId },
                data: { lifecycleStatus: "RUNNING", desiredState: "RUNNING" },
            }),
        ]);

        const db = ctx.getDataAccess().client;
        const member = await db.stackMember.findFirstOrThrow({ where: { stackId: saved.stackId, serviceName: "db" } });
        const storage = await db.objectStorageConnection.create({
            data: {
                organizationId: organization.id,
                name: "bucket",
                bucketName: "backups",
                endpoint: "https://s3.example.test",
                region: "test",
                encryptedAccessKeyId: "test",
                encryptedSecretKey: "test",
            },
        });
        const policy = await db.backupPolicy.create({
            data: {
                organizationId: organization.id,
                computeId: compute.id,
                appId: member.appId,
                storageConnectionId: storage.id,
                name: "Daily",
                kind: "DATABASE_LOGICAL",
                schedule: "0 3 * * *",
                encryptedRecoveryKey: "test",
            },
        });
        const run = await db.backupRun.create({
            data: {
                organizationId: organization.id,
                computeId: compute.id,
                policyId: policy.id,
                activeKey: policy.id,
                status: "RUNNING",
            },
        });
        await expect(stackLifecycleService.stop(organization.id, saved.stackId)).rejects.toThrow("Backup");
        expect(await stackState(saved.stackId)).toMatchObject({ desiredState: "RUNNING", lifecycleStatus: "RUNNING" });
        expect(lifecycleMocks.stopApp).not.toHaveBeenCalled();
        await db.backupRun.update({ where: { id: run.id }, data: { activeKey: null, status: "COMPLETED" } });

        const stopOrder: string[] = [];
        lifecycleMocks.stopApp.mockImplementation(async (app) => stopOrder.push(app.name));
        await stackLifecycleService.stop(organization.id, saved.stackId);
        await vi.waitFor(async () => {
            expect(await stackState(saved.stackId)).toMatchObject({
                desiredState: "STOPPED",
                lifecycleStatus: "STOPPED",
            });
        }, settled);
        expect(stopOrder).toEqual(["web", "api", "db"]);

        const startOrder: string[] = [];
        lifecycleMocks.startApp.mockImplementation(async (app) => startOrder.push(app.name));
        await stackLifecycleService.start(organization.id, saved.stackId);
        await vi.waitFor(async () => {
            expect(await stackState(saved.stackId)).toMatchObject({
                desiredState: "RUNNING",
                lifecycleStatus: "RUNNING",
            });
        }, settled);
        expect(startOrder).toEqual(["db", "api", "web"]);

        const restartOrder: string[] = [];
        lifecycleMocks.restartApp.mockImplementation(async (app) => restartOrder.push(app.name));
        await stackLifecycleService.restart(organization.id, saved.stackId);
        await vi.waitFor(async () => {
            expect(await stackState(saved.stackId)).toMatchObject({ lifecycleStatus: "RUNNING" });
            expect(restartOrder).toHaveLength(3);
        }, settled);
        expect(restartOrder).toEqual(["db", "api", "web"]);

        await expect(stackLifecycleService.delete(organization.id, saved.stackId, "wrong-name")).rejects.toThrow(
            "Enter the Stack name exactly to confirm",
        );
        lifecycleMocks.deleteById.mockImplementation(async (appId) => {
            await ctx.getDataAccess().client.app.delete({ where: { id: appId } });
        });
        await stackLifecycleService.delete(organization.id, saved.stackId, "platform");
        await vi.waitFor(async () => {
            expect(await ctx.getDataAccess().client.stack.findUnique({ where: { id: saved.stackId } })).toBeNull();
        }, settled);
        expect(lifecycleMocks.deleteById).toHaveBeenCalledTimes(3);
        expect(lifecycleMocks.publishNet).toHaveBeenCalledOnce();
        expect(await ctx.getDataAccess().client.app.count()).toBe(0);
    });

    function stackState(stackId: string) {
        return ctx.getDataAccess().client.stack.findUniqueOrThrow({
            where: { id: stackId },
            select: { desiredState: true, lifecycleStatus: true, lifecycleError: true },
        });
    }
});

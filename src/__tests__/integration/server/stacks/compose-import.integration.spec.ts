import { randomUUID } from "node:crypto";
import {
    createPrismaTestContext,
    createTestOrganizationAndCompute,
    createTestProjectAndEnvironment,
} from "@/__tests__/prisma-test.utils";
import appService from "@/server/apps/app.service";
import appSourceOwnershipService from "@/server/apps/app-source-ownership.service";
import appDeploymentService from "@/server/deployments/app-deployment.service";
import projectDeploymentService from "@/server/deployments/project-deployment.service";
import projectConnectionsService from "@/server/projects/project-connections.service";
import stackService from "@/server/stacks/stack.service";
import type { SaveStackDraftInput } from "@/shared/model/stack.model";

vi.mock("@/worker/jobs/stack-deployment-runner.service", () => ({
    default: { run: vi.fn(), reconcile: vi.fn() },
}));

const yaml = `services:
  web:
    image: acme/whoami:v1.11.0
    expose: [80]
    environment:
      MODE: original
    depends_on: [db]
  db:
    image: postgres:17
    environment:
      POSTGRES_PASSWORD: private
    expose: [5432]
    volumes:
      - data:/var/lib/postgresql/data
volumes:
  data:
`;

describe("Compose import into native Apps", () => {
    const ctx = createPrismaTestContext("compose-import");
    async function fixture() {
        const { organization, compute } = await createTestOrganizationAndCompute("import");
        const { project, environment } = await createTestProjectAndEnvironment("import", organization.id, compute.id);
        const input: SaveStackDraftInput = {
            projectId: project.id,
            environmentId: environment.id,
            name: "Storefront",
            source: { sourceType: "INLINE", sourceYaml: yaml },
            envFile: "",
        };
        return { organization, project, environment, compute, input };
    }
    it("imports once, leaves native settings editable, and deploys current settings without replacing storage", async () => {
        const { organization, environment, input } = await fixture();
        const requestId = randomUUID();
        const imported = await stackService.importCompose(organization.id, input, requestId);
        expect(await stackService.importCompose(organization.id, input, requestId)).toEqual(imported);
        const db = ctx.getDataAccess().client;
        expect(await db.app.count()).toBe(2);
        expect(await db.appDeployment.count()).toBe(0);
        const web = await db.app.findFirstOrThrow({ where: { name: "web" } });
        const postgres = await db.app.findFirstOrThrow({ where: { name: "db" } });
        expect(postgres.appType).toBe("POSTGRES");
        expect(await stackService.getAppMembership(organization.id, web.id)).toBeUndefined();
        await stackService.assertVariablesEditable(organization.id, web.id, ["MODE"]);
        await appService.save({
            id: web.id,
            memoryLimit: 768,
            containerImageSource: "acme/whoami:v1.10.0",
            variables: { MODE: "edited" },
        });
        const volume = await db.appVolume.findFirstOrThrow({ where: { appId: postgres.id } });
        expect(volume.stackVolumeName).toBeNull();
        await appSourceOwnershipService.assertVolumeEditable(db, { id: volume.id, containerMountPath: "/custom/data" });
        const pending = await projectDeploymentService.getPending(organization.id, environment.id, imported.appIds);
        expect(pending).toHaveLength(2);
        const connections = await projectConnectionsService.forEnvironments(organization.id, [environment.id]);
        expect(connections.get(environment.id)).toEqual([{ source: web.id, target: postgres.id, variables: [] }]);
        const deployment = await stackService.createReleaseAndDeploy(organization.id, imported.stackId);
        const child = await db.stackDeploymentApp.findFirstOrThrow({
            where: { stackDeploymentId: deployment.id, appId: web.id },
        });
        await appDeploymentService.run(web.id, child.deploymentId, async (snapshot) => {
            expect(snapshot.variables).toEqual({ MODE: "edited" });
            expect(snapshot.memoryLimit).toBe(768);
            expect(snapshot.containerImageSource).toBe("acme/whoami:v1.10.0");
            return "DEPLOYING";
        });
        expect(await db.appVolume.findFirstOrThrow({ where: { appId: postgres.id } })).toEqual(volume);
        expect(await projectDeploymentService.getPending(organization.id, environment.id, imported.appIds)).toEqual([]);
    });
    it("keeps unstarted Apps pending after a failed group and deploys surviving members after deletion", async () => {
        const { organization, environment, project, input } = await fixture();
        const imported = await stackService.importCompose(organization.id, input, randomUUID());
        const db = ctx.getDataAccess().client;
        const deployment = await stackService.createReleaseAndDeploy(organization.id, imported.stackId);
        await db.stackDeployment.update({ where: { id: deployment.id }, data: { status: "ERROR" } });
        await db.stack.update({ where: { id: imported.stackId }, data: { lifecycleStatus: "ERROR" } });
        expect(
            await projectDeploymentService.getPending(organization.id, environment.id, imported.appIds),
        ).toHaveLength(2);
        const web = await db.app.findFirstOrThrow({ where: { name: "web" } });
        const postgres = await db.app.findFirstOrThrow({ where: { name: "db" } });
        await db.app.delete({ where: { id: postgres.id } });
        const origin = { trigger: "deploy", triggeredBy: "Alex" } as const;
        expect(
            await projectDeploymentService.deploy(organization.id, project.id, environment.id, [web.id], origin),
        ).toEqual([{ appId: web.id, name: "web" }]);
        const latest = await db.stackDeployment.findFirstOrThrow({
            where: { stackId: imported.stackId, status: "PENDING" },
            include: { apps: true },
        });
        expect(latest.apps.map(({ appId }) => appId)).toEqual([web.id]);
    });
    it("rejects invalid imports without leaving Apps or a group", async () => {
        const { organization, input } = await fixture();
        await expect(
            stackService.importCompose(
                organization.id,
                { ...input, source: { sourceType: "INLINE", sourceYaml: "services: {}" } },
                randomUUID(),
            ),
        ).rejects.toThrow("Fix the problems in the Compose file");
        expect(await ctx.getDataAccess().client.stack.count()).toBe(0);
        expect(await ctx.getDataAccess().client.app.count()).toBe(0);
    });
    it("never merges a second import into the Apps of the first, so settings a file drops can't linger", async () => {
        const { organization, compute, input } = await fixture();
        const tuned = `services:
  db:
    image: postgres:17
    stop_signal: SIGQUIT
    stop_grace_period: 90s
    healthcheck:
      test: [CMD, pg_isready]
      start_period: 60s
      start_interval: 2s
`;
        const first = await stackService.importCompose(
            organization.id,
            { ...input, source: { sourceType: "INLINE", sourceYaml: tuned } },
            randomUUID(),
        );
        const plain = {
            ...input,
            name: "Storefront again",
            source: { sourceType: "INLINE" as const, sourceYaml: "services:\n  db:\n    image: postgres:17\n" },
        };
        await expect(stackService.importCompose(organization.id, plain, randomUUID())).rejects.toThrow(
            "db is already used as a Private address in this Environment",
        );
        const db = ctx.getDataAccess().client;
        expect(await db.app.findUniqueOrThrow({ where: { id: first.appIds[0] } })).toMatchObject({
            stopSignal: "SIGQUIT",
            stopGracePeriodSeconds: 90,
            healthCheckStartPeriodSeconds: 60,
            healthCheckStartIntervalSeconds: 2,
        });
        // Imported elsewhere, the file without those settings makes a new App with the defaults their absence means.
        const other = await createTestProjectAndEnvironment("again", organization.id, compute.id);
        const second = await stackService.importCompose(
            organization.id,
            { ...plain, projectId: other.project.id, environmentId: other.environment.id },
            randomUUID(),
        );
        expect(second.appIds).not.toContain(first.appIds[0]);
        expect(await db.app.findUniqueOrThrow({ where: { id: second.appIds[0] } })).toMatchObject({
            stopSignal: null,
            stopGracePeriodSeconds: null,
            healthCheckCommand: null,
            healthCheckStartPeriodSeconds: 0,
            healthCheckStartIntervalSeconds: 5,
        });
    });
    it("asks for another name when the Environment already has a Stack of that name", async () => {
        const { organization, input } = await fixture();
        await stackService.importCompose(organization.id, input, randomUUID());
        const other = {
            ...input,
            source: { sourceType: "INLINE" as const, sourceYaml: "services:\n  api:\n    image: nginx:alpine\n" },
        };
        await expect(stackService.importCompose(organization.id, other, randomUUID())).rejects.toThrow(
            "This Environment already has a Stack named Storefront. Choose another name.",
        );
        expect(await ctx.getDataAccess().client.app.count()).toBe(2);
    });
    it("rejects a foreign environment and changed retries", async () => {
        const { organization, input } = await fixture();
        await expect(stackService.importCompose(randomUUID(), input, randomUUID())).rejects.toThrow("Environment");
        const id = randomUUID();
        await stackService.importCompose(organization.id, input, id);
        await expect(stackService.importCompose(organization.id, { ...input, name: "Changed" }, id)).rejects.toThrow(
            "already completed",
        );
        expect(await ctx.getDataAccess().client.app.count()).toBe(2);
    });
});

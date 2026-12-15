import { migrationStatements } from "@/__tests__/migration-test.utils";
import {
    createPrismaTestContext,
    createTestOrganizationAndCompute,
    createTestProjectAndEnvironment,
} from "@/__tests__/prisma-test.utils";
import environmentService from "@/server/projects/environment.service";
import projectService from "@/server/projects/project.service";
import { projectHoldsData } from "@/server/projects/project-deletion.utils";

describe("environment service ownership boundaries", () => {
    const dbCtx = createPrismaTestContext("environment-service-ownership");

    const deployment = (appId: string, status: string, failedStage?: string) =>
        dbCtx.getDataAccess().client.appDeployment.create({
            data: { id: crypto.randomUUID(), appId, status, failedStage, forceBuild: false, trigger: "deploy" },
        });
    /** A Server of the Compute, which takes Servers once it is on generation 2. */
    const server = async (computeId: string) => {
        const client = dbCtx.getDataAccess().client;
        await client.compute.update({ where: { id: computeId }, data: { generation: 2 } });
        return client.computeNode.create({
            data: {
                computeId,
                name: `server-${crypto.randomUUID().slice(0, 8)}`,
                status: "ACTIVE",
                generation: 2,
                identityPublicKey: `ed25519:${crypto.randomUUID()}`,
                sealingPublicKey: `age1${crypto.randomUUID()}`,
                roles: ["general"],
            },
        });
    };

    it("stores shared variables encrypted and hands the editor text that reads back the same", async () => {
        const owner = await createTestOrganizationAndCompute("shared-owner");
        const other = await createTestOrganizationAndCompute("shared-other");
        const { environment } = await createTestProjectAndEnvironment(
            "Shared",
            owner.organization.id,
            owner.compute.id,
        );

        await environmentService.saveSharedVariables(
            owner.organization.id,
            environment.id,
            "# comment\nPEM='-----BEGIN-----\nprivate\n-----END-----'\nURL=postgres://db",
        );

        const stored = await dbCtx
            .getDataAccess()
            .client.environmentVariables.findUniqueOrThrow({ where: { environmentId: environment.id } });
        expect(stored.encryptedVariables).not.toContain("private");
        await expect(environmentService.getSharedVariables(owner.organization.id, environment.id)).resolves.toBe(
            "PEM='-----BEGIN-----\nprivate\n-----END-----'\nURL=postgres://db",
        );
        await expect(environmentService.getSharedVariables(other.organization.id, environment.id)).rejects.toThrow(
            "Environment not found.",
        );
        await expect(
            environmentService.saveSharedVariables(owner.organization.id, environment.id, "BAD-NAME=1"),
        ).rejects.toThrow("not a valid variable name");
    });

    it("does not list or load another Organization's Environments", async () => {
        const first = await createTestOrganizationAndCompute("environment-owner");
        const second = await createTestOrganizationAndCompute("environment-attacker");
        const { project, environment } = await createTestProjectAndEnvironment(
            "Owner",
            first.organization.id,
            first.compute.id,
        );

        await expect(environmentService.getAllForProject(second.organization.id, project.id)).resolves.toEqual([]);
        await expect(
            environmentService.getByIdForOrganization(second.organization.id, environment.id),
        ).resolves.toBeNull();
    });

    it("does not place an Environment on another Organization's Compute", async () => {
        const first = await createTestOrganizationAndCompute("environment-first");
        const second = await createTestOrganizationAndCompute("environment-second");
        const { project } = await createTestProjectAndEnvironment("First", first.organization.id, first.compute.id);

        await expect(
            environmentService.create(first.organization.id, project.id, {
                name: "Hostile",
                type: "STAGING",
                computeId: second.compute.id,
            }),
        ).rejects.toThrow("Project or Compute not found.");
    });

    it("does not change another Organization's Environment protection", async () => {
        const first = await createTestOrganizationAndCompute("protection-owner");
        const second = await createTestOrganizationAndCompute("protection-attacker");
        const { environment } = await createTestProjectAndEnvironment(
            "Protected",
            first.organization.id,
            first.compute.id,
        );

        await expect(environmentService.setProtection(second.organization.id, environment.id, false)).rejects.toThrow(
            "Environment not found.",
        );
        await expect(
            environmentService.setProtection(first.organization.id, environment.id, false),
        ).resolves.toMatchObject({
            id: environment.id,
            protected: false,
        });
    });

    it("protects a Project's Environment from deletion once an App in it holds data, and only once", async () => {
        const client = dbCtx.getDataAccess().client;
        const { organization, compute } = await createTestOrganizationAndCompute("protection-on-data");
        const project = await projectService.create(organization.id, compute.id, "Shop");
        const production = await client.environment.findFirstOrThrow({ where: { projectId: project.id } });
        expect(production).toMatchObject({ protected: false, deployedAt: null });
        const web = await client.app.create({
            data: { name: "web", projectId: project.id, environmentId: production.id },
        });
        const holdsData = async () => projectHoldsData((await projectService.getAll(organization.id))[0]);

        // A first Deployment whose image never pulled ran nothing.
        await deployment(web.id, "ERROR", "IMAGE");
        await environmentService.markDeployed(web.id);
        await expect(client.environment.findUniqueOrThrow({ where: { id: production.id } })).resolves.toMatchObject({
            protected: false,
            deployedAt: null,
        });
        expect(await holdsData()).toBe(false);

        // One whose Replicas started and then crashed did.
        await deployment(web.id, "ERROR", "ROLLOUT");
        await environmentService.markDeployed(web.id);
        const deployed = await client.environment.findUniqueOrThrow({ where: { id: production.id } });
        expect(deployed.protected).toBe(true);
        expect(deployed.deployedAt).toBeInstanceOf(Date);
        expect(await holdsData()).toBe(true);

        // Someone turned it off on purpose: later Deployments leave it off.
        await environmentService.setProtection(organization.id, production.id, false);
        await deployment(web.id, "APPLIED");
        await environmentService.markDeployed(web.id);
        await expect(client.environment.findUniqueOrThrow({ where: { id: production.id } })).resolves.toMatchObject({
            protected: false,
            deployedAt: deployed.deployedAt,
        });
    });

    it("protects an Environment once a Volume of an App in it was placed on a Server", async () => {
        const client = dbCtx.getDataAccess().client;
        const { organization, compute } = await createTestOrganizationAndCompute("protection-on-volume");
        const { environment } = await createTestProjectAndEnvironment("Volume", organization.id, compute.id);
        const app = await client.app.create({
            data: { name: "db", projectId: environment.projectId, environmentId: environment.id },
        });
        await client.appVolume.create({
            data: { appId: app.id, containerMountPath: "/data", size: 100, serverId: (await server(compute.id)).id },
        });

        await environmentService.markDeployed(app.id);

        await expect(client.environment.findUniqueOrThrow({ where: { id: environment.id } })).resolves.toMatchObject({
            protected: true,
            deployedAt: expect.any(Date),
        });
    });

    it("records which Environments held data before, and keeps protection as people set it", async () => {
        const client = dbCtx.getDataAccess().client;
        const { organization, compute } = await createTestOrganizationAndCompute("protection-migration");
        const { project } = await createTestProjectAndEnvironment("Migrated", organization.id, compute.id);
        const environment = async (name: string, type: string, protectedEnvironment: boolean) => {
            const created = await environmentService.create(organization.id, project.id, {
                name,
                type: type as "STAGING",
                computeId: compute.id,
            });
            return client.environment.update({ where: { id: created.id }, data: { protected: protectedEnvironment } });
        };
        const app = (environmentId: string, name: string) =>
            client.app.create({ data: { name, projectId: project.id, environmentId } });

        // A database whose last restart is still rolling out, its Volume on a Server.
        const restarting = await environment("Restarting", "PRODUCTION", true);
        const database = await app(restarting.id, "db");
        await deployment(database.id, "DEPLOYING");
        await client.appVolume.create({
            data: {
                appId: database.id,
                containerMountPath: "/data",
                size: 100,
                serverId: (await server(compute.id)).id,
            },
        });
        // A Staging that ran, whose protection someone turned off.
        const staging = await environment("Staging", "STAGING", false);
        await deployment((await app(staging.id, "web")).id, "APPLIED");
        // An App that never got past its image keeps whatever protection it had, and records nothing.
        const unpulled = await environment("Unpulled", "DEVELOPMENT", true);
        await deployment((await app(unpulled.id, "api")).id, "ERROR", "IMAGE");
        // No Apps: nothing to lose.
        const empty = await environment("Empty", "CUSTOM", true);
        const preview = await environment("PR 7", "PREVIEW", false);
        await deployment((await app(preview.id, "web-pr-7")).id, "APPLIED");

        for (const statement of await migrationStatements("20270124130000_environment_deployed_at"))
            if (statement.startsWith("UPDATE")) await client.$executeRawUnsafe(statement);

        const stateOf = async (id: string) =>
            client.environment.findUniqueOrThrow({ where: { id }, select: { protected: true, deployedAt: true } });
        await expect(stateOf(restarting.id)).resolves.toEqual({ protected: true, deployedAt: expect.any(Date) });
        await expect(stateOf(staging.id)).resolves.toEqual({ protected: false, deployedAt: expect.any(Date) });
        await expect(stateOf(unpulled.id)).resolves.toEqual({ protected: true, deployedAt: null });
        await expect(stateOf(empty.id)).resolves.toEqual({ protected: false, deployedAt: null });
        await expect(stateOf(preview.id)).resolves.toEqual({ protected: false, deployedAt: null });
    });

    it("never protects an Environment Preview", async () => {
        const client = dbCtx.getDataAccess().client;
        const { organization, compute } = await createTestOrganizationAndCompute("protection-preview");
        const { project } = await createTestProjectAndEnvironment("Preview", organization.id, compute.id);
        const preview = await environmentService.create(organization.id, project.id, {
            name: "PR #4",
            type: "PREVIEW",
            computeId: compute.id,
        });
        const web = await client.app.create({
            data: { name: "web", projectId: project.id, environmentId: preview.id },
        });

        await deployment(web.id, "APPLIED");
        await environmentService.markDeployed(web.id);

        await expect(client.environment.findUniqueOrThrow({ where: { id: preview.id } })).resolves.toMatchObject({
            protected: false,
            deployedAt: null,
        });
    });

    it("deletes an Environment that never held data without turning anything off first", async () => {
        const { organization, compute } = await createTestOrganizationAndCompute("delete-empty");
        const project = await projectService.create(organization.id, compute.id, "Empty");
        const staging = await environmentService.create(organization.id, project.id, {
            name: "Staging",
            type: "STAGING",
            computeId: compute.id,
        });

        await environmentService.delete(organization.id, staging.id, "Staging");

        await expect(
            dbCtx.getDataAccess().client.environment.findUnique({ where: { id: staging.id } }),
        ).resolves.toBeNull();
    });
});

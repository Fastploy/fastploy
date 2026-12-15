import {
    createPrismaTestContext,
    createTestOrganizationAndCompute,
    createTestProjectAndEnvironment,
} from "@/__tests__/prisma-test.utils";
import environmentService from "@/server/projects/environment.service";
import projectService from "@/server/projects/project.service";

describe("environment service ownership boundaries", () => {
    const dbCtx = createPrismaTestContext("environment-service-ownership");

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

    it("protects a Project's Environment from deletion once an App in it first deploys, and only once", async () => {
        const client = dbCtx.getDataAccess().client;
        const { organization, compute } = await createTestOrganizationAndCompute("protection-on-data");
        const project = await projectService.create(organization.id, compute.id, "Shop");
        const production = await client.environment.findFirstOrThrow({ where: { projectId: project.id } });
        expect(production).toMatchObject({ protected: false, deployedAt: null });
        const web = await client.app.create({
            data: { name: "web", projectId: project.id, environmentId: production.id },
        });

        await environmentService.markDeployed(web.id);

        const deployed = await client.environment.findUniqueOrThrow({ where: { id: production.id } });
        expect(deployed.protected).toBe(true);
        expect(deployed.deployedAt).toBeInstanceOf(Date);

        // Someone turned it off on purpose: later Deployments leave it off.
        await environmentService.setProtection(organization.id, production.id, false);
        await environmentService.markDeployed(web.id);
        await expect(client.environment.findUniqueOrThrow({ where: { id: production.id } })).resolves.toMatchObject({
            protected: false,
            deployedAt: deployed.deployedAt,
        });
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

import { createPrismaTestContext, createTestOrganizationAndCompute } from "@/__tests__/prisma-test.utils";
import projectService from "@/server/projects/project.service";
import { liveChanges } from "@/server/utils/live-changes.utils";

describe("Project creation", () => {
    const ctx = createPrismaTestContext("project-creation");
    const db = () => ctx.getDataAccess().client;

    afterEach(() => {
        vi.restoreAllMocks();
    });

    it("makes the Project with its Production Environment on the Compute, unprotected until something deploys, and tells the Organization", async () => {
        const { organization, compute } = await createTestOrganizationAndCompute("project-creation");
        const publish = vi.spyOn(liveChanges, "publish");

        const project = await projectService.create(organization.id, compute.id, "Shop");

        expect(project).toMatchObject({ organizationId: organization.id, name: "Shop" });
        expect(await db().environment.findMany({ where: { projectId: project.id } })).toEqual([
            expect.objectContaining({
                name: "Production",
                type: "PRODUCTION",
                protected: false,
                deployedAt: null,
                computeId: compute.id,
            }),
        ]);
        expect(publish).toHaveBeenCalledWith({ topic: "organization", id: organization.id, kind: "projects" });
    });

    it("refuses a second Project of the same name in the Organization, keeping only the first", async () => {
        const { organization, compute } = await createTestOrganizationAndCompute("project-creation");
        await projectService.create(organization.id, compute.id, "Shop");

        await expect(projectService.create(organization.id, compute.id, "Shop")).rejects.toThrow(
            "A Project with this name already exists.",
        );

        expect(await db().project.count({ where: { organizationId: organization.id } })).toBe(1);
        expect(await db().environment.count({ where: { organizationId: organization.id } })).toBe(1);
    });

    it("makes nothing when its Environment cannot be made, as on a Compute of another Organization", async () => {
        const { organization } = await createTestOrganizationAndCompute("project-creation");
        const { compute: elsewhere } = await createTestOrganizationAndCompute("project-creation-elsewhere");

        await expect(projectService.create(organization.id, elsewhere.id, "Shop")).rejects.toThrow(
            "Project or Compute not found.",
        );

        expect(await db().project.count({ where: { organizationId: organization.id } })).toBe(0);
    });
});

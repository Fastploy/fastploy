import {
    createPrismaTestContext,
    createTestOrganizationAndCompute,
    createTestProjectAndEnvironment,
} from "@/__tests__/prisma-test.utils";
import appService from "@/server/apps/app.service";

describe("app service naming", () => {
    createPrismaTestContext("app-service-naming");

    it("numbers a second App with a taken name, and refuses to rename onto one", async () => {
        const { organization, compute } = await createTestOrganizationAndCompute("naming");
        const { project, environment } = await createTestProjectAndEnvironment("Naming", organization.id, compute.id);
        const create = () =>
            appService.save({ name: "PostgreSQL", projectId: project.id, environmentId: environment.id });

        const first = await create();
        const second = await create();
        const third = await create();

        expect([first.name, second.name, third.name]).toEqual(["PostgreSQL", "PostgreSQL 2", "PostgreSQL 3"]);
        expect(new Set([first.id, second.id, third.id]).size).toBe(3);
        await expect(appService.save({ id: third.id, name: "PostgreSQL" })).rejects.toThrow(
            "An App named PostgreSQL already exists in this Environment.",
        );
    });

    it("refuses a name whose reference another App of the Environment already has, its ID-based one included", async () => {
        const { organization, compute } = await createTestOrganizationAndCompute("references");
        const { project, environment } = await createTestProjectAndEnvironment("Refs", organization.id, compute.id);
        const other = await createTestProjectAndEnvironment("Other", organization.id, compute.id);
        const create = (name: string, target = { project, environment }) =>
            appService.save({ name, projectId: target.project.id, environmentId: target.environment.id });

        const api = await create("My API");
        await expect(create("my-api")).rejects.toThrow(
            "My API already has the reference name my-api in this Environment. Choose another name.",
        );
        // Another Environment has references of its own.
        await expect(create("my-api", other)).resolves.toMatchObject({ name: "my-api" });

        // An App named only with other characters goes by its ID, which a later name cannot take.
        const unnamed = await create("日本");
        const byId = unnamed.id.replace(/-+/g, "-");
        await expect(create(byId)).rejects.toThrow(`日本 already has the reference name ${byId} in this Environment.`);

        // Renaming onto another App's reference is refused; renaming to its own reference is not.
        const worker = await create("Worker");
        await expect(appService.save({ id: worker.id, name: "MY_API" })).rejects.toThrow(
            "My API already has the reference name my-api in this Environment.",
        );
        await expect(appService.save({ id: api.id, name: "my api" })).resolves.toMatchObject({ name: "my api" });
    });
});

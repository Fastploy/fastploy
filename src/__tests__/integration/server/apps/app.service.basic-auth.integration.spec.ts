import {
    createPrismaTestContext,
    createTestOrganizationAndCompute,
    createTestProjectAndEnvironment,
} from "@/__tests__/prisma-test.utils";
import appService from "@/server/apps/app.service";
import containerRegistryConnectionService from "@/server/connections/container-registry-connection.service";

// Saving a Registry connection signs in to the registry first; these specs are about stored credentials.
vi.mock("@/server/adapters/container-registry.adapter", async (original) => ({
    ...(await original<typeof import("@/server/adapters/container-registry.adapter")>()),
    default: { checkCredentials: vi.fn(async () => undefined) },
}));

describe("app.service – BasicAuth CRUD", () => {
    const ctx = createPrismaTestContext("app-service-basic-auth");

    async function createProjectAndApp() {
        const { organization, compute } = await createTestOrganizationAndCompute("basic-auth");
        const { project, environment } = await createTestProjectAndEnvironment(
            "basic-auth",
            organization.id,
            compute.id,
        );
        const app = await ctx.getDataAccess().client.app.create({
            data: { id: "app-test-id", name: "test-app", projectId: project.id, environmentId: environment.id },
        });
        return { project, app };
    }

    describe("saveBasicAuth", () => {
        it("creates a new basicAuth entry", async () => {
            const { app } = await createProjectAndApp();

            const result = await appService.saveBasicAuth({
                appId: app.id,
                username: "alice",
                password: "secret123",
            });

            expect(result.id).toBeDefined();
            expect(result.username).toBe("alice");
            expect(result.password).toBe("");
            expect(result.appId).toBe(app.id);
        });

        it("updates an existing basicAuth entry", async () => {
            const { app } = await createProjectAndApp();

            const created = await appService.saveBasicAuth({
                appId: app.id,
                username: "alice",
                password: "secret123",
            });

            const updated = await appService.saveBasicAuth({
                id: created.id,
                appId: app.id,
                username: "alice-updated",
                password: "newpass456",
            });

            expect(updated.id).toBe(created.id);
            expect(updated.username).toBe("alice-updated");
            expect(updated.password).toBe("");
        });

        it("persists created basicAuth to the database", async () => {
            const { app } = await createProjectAndApp();

            await appService.saveBasicAuth({
                appId: app.id,
                username: "bob",
                password: "bobpass",
            });

            const rows = await ctx.getDataAccess().client.appBasicAuth.findMany();
            expect(rows).toHaveLength(1);
            expect(rows[0].username).toBe("bob");
            expect(rows[0].password).toMatch(/^v1:/);
            expect(rows[0].password).not.toContain("bobpass");

            const displayApp = await appService.getExtendedById(app.id);
            const executionApp = await appService.getExtendedForExecution(app.id);
            expect(displayApp.appBasicAuths[0]).not.toHaveProperty("password");
            expect(executionApp.appBasicAuths[0].password).toBe("bobpass");
        });

        it("allows multiple basicAuth entries per app", async () => {
            const { app } = await createProjectAndApp();

            await appService.saveBasicAuth({ appId: app.id, username: "user1", password: "pass1" });
            await appService.saveBasicAuth({ appId: app.id, username: "user2", password: "pass2" });

            const rows = await ctx.getDataAccess().client.appBasicAuth.findMany();
            expect(rows).toHaveLength(2);
        });
        it("refuses a second login with a username the App has, which the proxy would drop", async () => {
            const { app } = await createProjectAndApp();
            const alice = await appService.saveBasicAuth({ appId: app.id, username: "alice", password: "one" });
            const bob = await appService.saveBasicAuth({ appId: app.id, username: "bob", password: "two" });

            await expect(
                appService.saveBasicAuth({ appId: app.id, username: "alice", password: "three" }),
            ).rejects.toThrow("There is a login for alice already.");
            await expect(
                appService.saveBasicAuth({ id: bob.id, appId: app.id, username: "alice", password: "three" }),
            ).rejects.toThrow("There is a login for alice already.");
            // Saving a login under its own name sets a new password.
            await appService.saveBasicAuth({ id: alice.id, appId: app.id, username: "alice", password: "four" });

            const rows = await ctx.getDataAccess().client.appBasicAuth.findMany({ orderBy: { username: "asc" } });
            expect(rows.map(({ username }) => username)).toEqual(["alice", "bob"]);
        });
    });

    describe("getBasicAuthById", () => {
        it("returns the basicAuth entry by id", async () => {
            const { app } = await createProjectAndApp();

            const created = await appService.saveBasicAuth({
                appId: app.id,
                username: "charlie",
                password: "charliepass",
            });

            const fetched = await appService.getBasicAuthById(created.id);

            expect(fetched.id).toBe(created.id);
            expect(fetched.username).toBe("charlie");
        });

        it("throws when id does not exist", async () => {
            await expect(appService.getBasicAuthById("non-existent-id")).rejects.toThrow();
        });
    });

    describe("deleteBasicAuthById", () => {
        it("removes the basicAuth entry from the database", async () => {
            const { app } = await createProjectAndApp();

            const created = await appService.saveBasicAuth({
                appId: app.id,
                username: "dave",
                password: "davepass",
            });

            await appService.deleteBasicAuthById(created.id);

            const rows = await ctx.getDataAccess().client.appBasicAuth.findMany();
            expect(rows).toHaveLength(0);
        });

        it("does nothing when id does not exist", async () => {
            await expect(appService.deleteBasicAuthById("non-existent-id")).resolves.not.toThrow();
        });

        it("only deletes the targeted entry, leaving others intact", async () => {
            const { app } = await createProjectAndApp();

            const first = await appService.saveBasicAuth({ appId: app.id, username: "eve", password: "evepass" });
            await appService.saveBasicAuth({ appId: app.id, username: "frank", password: "frankpass" });

            await appService.deleteBasicAuthById(first.id);

            const rows = await ctx.getDataAccess().client.appBasicAuth.findMany();
            expect(rows).toHaveLength(1);
            expect(rows[0].username).toBe("frank");
        });
    });

    describe("credential boundaries", () => {
        it("returns sanitized app data when a saved Registry credential cannot be decrypted", async () => {
            const { project, app } = await createProjectAndApp();
            const connection = await ctx.getDataAccess().client.containerRegistryConnection.create({
                data: {
                    organizationId: project.organizationId,
                    name: "stale-registry",
                    registryHost: "ghcr.io",
                    encryptedPassword: "v1:AAAAAAAAAAAAAAAA:AAAAAAAAAAAAAAAAAAAAAA==:AQ==",
                },
            });
            await ctx.getDataAccess().client.app.update({
                where: { id: app.id },
                data: {
                    containerRegistryConnectionId: connection.id,
                    sourceType: "CONTAINER",
                    containerImageSource: "ghcr.io/fastploy/app:1.0",
                },
            });

            const displayApp = await appService.getExtendedById(app.id);

            expect(displayApp).not.toHaveProperty("containerRegistryPassword");
            await expect(appService.getExtendedForExecution(app.id)).rejects.toThrow(
                "Couldn't read this Container Registry's credentials. Save its password again.",
            );
        });

        it("replaces an unreadable Registry credential when a new password is supplied", async () => {
            const { project } = await createProjectAndApp();
            const connection = await ctx.getDataAccess().client.containerRegistryConnection.create({
                data: {
                    organizationId: project.organizationId,
                    name: "stale-registry",
                    registryHost: "ghcr.io",
                    encryptedPassword: "v1:AAAAAAAAAAAAAAAA:AAAAAAAAAAAAAAAAAAAAAA==:AQ==",
                },
            });

            await containerRegistryConnectionService.save(project.organizationId, {
                id: connection.id,
                name: connection.name,
                provider: "GHCR",
                registryHost: connection.registryHost,
                username: "demo-user",
                password: "replacement-secret",
            });

            const credentials = await containerRegistryConnectionService.getCredentials(
                project.organizationId,
                connection.id,
            );
            expect(credentials.password).toBe("replacement-secret");
        });
    });
});

import { createPrismaTestContext, createTestProjectAndEnvironment } from "@/__tests__/prisma-test.utils";
import { handleApiV1Request } from "@/api/v1/api-index";
import restApiKeyService from "@/server/auth/rest-api-key.service";
import userService from "@/server/auth/user.service";
import { EnvVarUtils } from "@/server/utils/env-var.utils";

describe("REST API v1 Environments and variables", () => {
    const dbCtx = createPrismaTestContext("variables-api");
    beforeEach(() => vi.stubEnv("BETTER_AUTH_SECRET", "test-better-auth-secret"));

    async function setup() {
        const { user, organization } = await userService.registerUser(
            `variables-${crypto.randomUUID()}@example.com`,
            "test-password",
        );
        const compute = await dbCtx.getDataAccess().client.compute.create({
            data: { organizationId: organization.id, name: "Compute", status: "READY" },
        });
        const { project, environment } = await createTestProjectAndEnvironment("Shop", organization.id, compute.id);
        const app = await dbCtx.getDataAccess().client.app.create({
            data: {
                id: "app-web",
                name: "web",
                projectId: project.id,
                environmentId: environment.id,
                encryptedVariables: EnvVarUtils.encrypt({ KEEP: "1", OLD: "x" }),
            },
        });
        const key = (options = {}) =>
            restApiKeyService.create(user.id, organization.id, { name: crypto.randomUUID(), ...options });
        return { organization, project, environment, app, key };
    }

    const call = (key: string, path: string, body?: unknown) =>
        handleApiV1Request(
            new Request(`http://fastploy.test/api/v1${path}`, {
                method: body === undefined ? "GET" : "POST",
                headers: { authorization: `Bearer ${key}`, "content-type": "application/json" },
                body: body === undefined ? undefined : JSON.stringify(body),
            }),
        );

    it("lists Environments and sets an App's variables by name, never returning values", async () => {
        const { project, environment, app, key } = await setup();
        const admin = await key();

        const environments = await (await call(admin, `/environments?projectId=${project.id}`)).json();
        expect(environments.map((listed: { id: string }) => listed.id)).toEqual([environment.id]);

        const set = await call(admin, `/apps/${app.id}/variables`, { variables: { NEW: "secret-value", OLD: null } });
        expect(await set.json()).toEqual({ names: ["KEEP", "NEW"] });
        const listed = await call(admin, `/apps/${app.id}/variables`);
        const body = await listed.text();
        // Not linked to Zeeli Vault, so the App receives no Vault keys whatever its selection says.
        expect(JSON.parse(body)).toEqual({
            names: ["KEEP", "NEW"],
            buildVariableNames: [],
            vaultSelection: null,
            vaultKeys: [],
        });
        expect(body).not.toContain("secret-value");
        await dbCtx.getDataAccess().client.zeeliVaultLink.create({
            data: {
                environmentId: environment.id,
                vaultLinkId: "link-1",
                vaultOrganizationId: "vault-org",
                vaultOrganizationName: "Acme",
                vaultProjectId: "vault-project",
                vaultProjectName: "shop",
                vaultEnvironmentId: "vault-env",
                vaultEnvironmentName: "production",
            },
        });
        expect(await (await call(admin, `/apps/${app.id}/variables`)).json()).toEqual({
            names: ["KEEP", "NEW"],
            buildVariableNames: [],
            vaultSelection: "ALL",
            vaultKeys: [],
        });
        const stored = await dbCtx.getDataAccess().client.app.findUniqueOrThrow({ where: { id: app.id } });
        expect(EnvVarUtils.decrypt(stored.encryptedVariables)).toEqual({ KEEP: "1", NEW: "secret-value" });
    });

    it("marks variables Used at build by name, and unmarks one that is removed", async () => {
        const { app, key } = await setup();
        const admin = await key();
        const build = (changes: Record<string, boolean>) =>
            call(admin, `/apps/${app.id}/variables/build`, { build: changes });

        expect(await (await build({ NEW: true, KEEP: true, VITE_API: true })).json()).toEqual({
            buildVariableNames: ["KEEP", "NEW"],
        });
        expect(await (await build({ NEW: false })).json()).toEqual({ buildVariableNames: ["KEEP"] });
        await call(admin, `/apps/${app.id}/variables`, { variables: { KEEP: null } });
        const listed = await (await call(admin, `/apps/${app.id}/variables`)).json();
        expect(listed).toMatchObject({ names: ["OLD"], buildVariableNames: [] });
    });

    it("refuses to change a variable fastploy.yaml sets and changes the others", async () => {
        const { organization, project, environment, app, key } = await setup();
        const admin = await key();
        const db = dbCtx.getDataAccess().client;
        const stack = await db.stack.create({
            data: {
                name: "shop",
                organizationId: organization.id,
                projectId: project.id,
                environmentId: environment.id,
            },
        });
        await db.stackMember.create({
            data: { stackId: stack.id, serviceName: "web", appId: app.id, managedFields: '["env.KEEP"]' },
        });

        const refused = await call(admin, `/apps/${app.id}/variables`, { variables: { KEEP: "2" } });
        expect(refused.status).toBeGreaterThanOrEqual(400);
        expect(JSON.stringify(await refused.json())).toContain("KEEP is managed by fastploy.yaml in Stack shop");
        const set = await call(admin, `/apps/${app.id}/variables`, { variables: { OLD: "y" } });
        expect(await set.json()).toEqual({ names: ["KEEP", "OLD"] });
        await db.stackMember.updateMany({
            where: { appId: app.id },
            data: { managedFields: '["buildVariableNames"]' },
        });
        const marked = await call(admin, `/apps/${app.id}/variables/build`, { build: { OLD: true } });
        expect(marked.status).toBeGreaterThanOrEqual(400);
        expect(JSON.stringify(await marked.json())).toContain("Change build.env in the file instead.");
        const stored = await db.app.findUniqueOrThrow({ where: { id: app.id } });
        expect(EnvVarUtils.decrypt(stored.encryptedVariables)).toEqual({ KEEP: "1", OLD: "y" });
    });

    it("sets shared variables for admins and keeps read-only keys from changing anything", async () => {
        const { environment, app, key } = await setup();
        const admin = await key();
        const reader = await key({ role: "READ" });

        const shared = await call(admin, `/environments/${environment.id}/variables`, { variables: { REGION: "eu" } });
        expect(await shared.json()).toEqual({ names: ["REGION"] });
        expect(await (await call(reader, `/environments/${environment.id}/variables`)).json()).toEqual({
            names: ["REGION"],
        });

        const refused = await call(reader, `/apps/${app.id}/variables`, { variables: { NEW: "x" } });
        expect(refused.status).toBe(403);
        expect((await refused.json()).detail).toBe("This API key can only read.");
        const invalid = await call(admin, `/apps/${app.id}/variables`, { variables: { "BAD-NAME": "x" } });
        expect(invalid.status).toBe(400);
        const empty = await call(admin, `/apps/${app.id}/variables`, { variables: {} });
        expect(empty.status).toBe(422);
    });
});

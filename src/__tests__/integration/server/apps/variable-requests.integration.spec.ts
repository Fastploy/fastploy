import { createPrismaTestContext, createTestProjectAndEnvironment } from "@/__tests__/prisma-test.utils";
import { handleApiV1Request } from "@/api/v1/api-index";
import variableRequestService from "@/server/apps/variable-request.service";
import restApiKeyService from "@/server/auth/rest-api-key.service";
import userService from "@/server/auth/user.service";
import { EnvVarUtils } from "@/server/utils/env-var.utils";

describe("variable requests", () => {
    const dbCtx = createPrismaTestContext("variable-requests");
    beforeEach(() => {
        vi.stubEnv("BETTER_AUTH_SECRET", "test-better-auth-secret");
        vi.stubEnv("PUBLIC_URL", "https://app.fastploy.test");
    });

    async function setup() {
        const { user, organization } = await userService.registerUser(
            `requests-${crypto.randomUUID()}@example.com`,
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
                encryptedVariables: EnvVarUtils.encrypt({ STRIPE_SECRET_KEY: "old" }),
            },
        });
        const key = await restApiKeyService.create(user.id, organization.id, { name: "agent", role: "DEPLOY" });
        const call = (path: string, body?: unknown) =>
            handleApiV1Request(
                new Request(`http://fastploy.test/api/v1${path}`, {
                    method: body === undefined ? "GET" : "POST",
                    headers: { authorization: `Bearer ${key}`, "content-type": "application/json" },
                    body: body === undefined ? undefined : JSON.stringify(body),
                }),
            );
        return { user, organization, environment, app, call };
    }

    it("lets an agent ask for values it never sees, and learn when a person set them", async () => {
        const { organization, user, app, call } = await setup();

        const created = await (
            await call("/variable-requests", {
                appId: app.id,
                names: ["STRIPE_SECRET_KEY", "RESEND_API_KEY"],
                note: "for checkout",
            })
        ).json();
        expect(created).toMatchObject({
            url: `https://app.fastploy.test/variable-requests/${created.id}`,
            names: ["STRIPE_SECRET_KEY", "RESEND_API_KEY"],
            set: ["STRIPE_SECRET_KEY"],
            completedAt: null,
            expired: false,
        });
        const stored = await dbCtx.getDataAccess().client.variableRequest.findUniqueOrThrow({
            where: { id: created.id },
        });
        expect(stored.requestedByUserId).toBe(user.id);

        const partly = await variableRequestService.fulfill(organization.id, created.id, {
            STRIPE_SECRET_KEY: "",
            RESEND_API_KEY: "re_secret",
        });
        expect(partly.completedAt).not.toBeNull();
        const status = await (await call(`/variable-requests/${created.id}`)).text();
        expect(JSON.parse(status)).toMatchObject({ set: ["STRIPE_SECRET_KEY", "RESEND_API_KEY"] });
        expect(status).not.toContain("re_secret");
        const saved = await dbCtx.getDataAccess().client.app.findUniqueOrThrow({ where: { id: app.id } });
        expect(EnvVarUtils.decrypt(saved.encryptedVariables)).toEqual({
            STRIPE_SECRET_KEY: "old",
            RESEND_API_KEY: "re_secret",
        });
        await expect(
            variableRequestService.fulfill(organization.id, created.id, { RESEND_API_KEY: "again" }),
        ).rejects.toThrow("These variables were already set.");
    });

    it("sends shared variables to the Environment and refuses what was not asked for", async () => {
        const { organization, user, environment, call } = await setup();
        const denied = await call("/variable-requests", { environmentId: environment.id, names: ["REGION"] });
        expect(denied.status).toBe(200);
        const created = await denied.json();

        await expect(variableRequestService.fulfill(organization.id, created.id, { OTHER: "x" })).rejects.toThrow(
            "These names were not requested: OTHER.",
        );
        await expect(variableRequestService.fulfill(organization.id, created.id, { REGION: "" })).rejects.toThrow(
            "Enter at least one value.",
        );
        await variableRequestService.fulfill(organization.id, created.id, { REGION: "eu" });
        const shared = await dbCtx.getDataAccess().client.environmentVariables.findUniqueOrThrow({
            where: { environmentId: environment.id },
        });
        expect(EnvVarUtils.decrypt(shared.encryptedVariables)).toEqual({ REGION: "eu" });

        const late = await variableRequestService.create(organization.id, user.id, {
            environmentId: environment.id,
            names: ["LATE"],
            preview: false,
        });
        await dbCtx.getDataAccess().client.variableRequest.update({
            where: { id: late.id },
            data: { expiresAt: new Date(Date.now() - 1000) },
        });
        await expect(variableRequestService.status(organization.id, late.id)).resolves.toMatchObject({ expired: true });
        await expect(variableRequestService.fulfill(organization.id, late.id, { LATE: "x" })).rejects.toThrow(
            "This request expired.",
        );
    });

    it("refuses targets outside the Organization and bad requests", async () => {
        const { call } = await setup();
        expect((await call("/variable-requests", { appId: "missing", names: ["A"] })).status).toBe(400);
        expect((await call("/variable-requests", { names: ["A"] })).status).toBe(422);
        expect((await call("/variable-requests", { appId: "app-web", names: ["BAD-NAME"] })).status).toBe(422);
        // A request that is missing, or another Organization's, is not found, as every ID the path names.
        expect((await call("/variable-requests/missing")).status).toBe(404);
    });
});

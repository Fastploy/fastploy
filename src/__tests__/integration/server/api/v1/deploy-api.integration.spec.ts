// Nothing runs on a Server here.
vi.mock("@/server/signals/rollout.signal", () => ({ rolloutSignal: { publish: vi.fn(async () => undefined) } }));

import { createPrismaTestContext, createTestProjectAndEnvironment } from "@/__tests__/prisma-test.utils";
import { handleApiV1Request } from "@/api/v1/api-index";
import appService from "@/server/apps/app.service";
import restApiKeyService from "@/server/auth/rest-api-key.service";
import userService from "@/server/auth/user.service";
import appDeploymentService from "@/server/deployments/app-deployment.service";

describe("REST API v1 deploys", () => {
    const ctx = createPrismaTestContext("deploy-api");
    beforeEach(() => vi.stubEnv("BETTER_AUTH_SECRET", "test-better-auth-secret"));

    it("answers a deploy the worker tries again as started, with its status and why it waits", async () => {
        const { user, organization } = await userService.registerUser(
            `deploys-${crypto.randomUUID()}@example.com`,
            "test-password",
        );
        const client = ctx.getDataAccess().client;
        const compute = await client.compute.create({
            data: { organizationId: organization.id, name: "Compute", status: "READY" },
        });
        const { project, environment } = await createTestProjectAndEnvironment("Shop", organization.id, compute.id);
        const app = await appService.save({
            name: "web",
            projectId: project.id,
            environmentId: environment.id,
            sourceType: "CONTAINER",
            containerImageSource: "acme/web:v1",
            replicas: 1,
        });
        const key = await restApiKeyService.create(user.id, organization.id, { name: crypto.randomUUID() });
        // The attempt fails the way an offline Compute Agent does: the request stays open for the worker.
        vi.spyOn(appService, "buildAndDeploy").mockImplementationOnce(async (appId, _force, _id, _revision, origin) => {
            const deploymentId = crypto.randomUUID();
            const execution = await appService.getExtendedForExecution(appId);
            const by = origin ?? { trigger: "api", triggeredBy: null };
            await appDeploymentService.reserve(appId, deploymentId, false, by, async () => execution);
            await appDeploymentService.run(appId, deploymentId, async () => {
                throw new Error("Compute Agent is offline.");
            });
            return deploymentId;
        });

        const response = await handleApiV1Request(
            new Request(`http://fastploy.test/api/v1/apps/${app.id}/deploy`, {
                method: "POST",
                headers: { authorization: `Bearer ${key}` },
            }),
        );

        expect(response.status).toBe(200);
        expect(await response.json()).toEqual({
            deploymentId: expect.any(String),
            status: "PENDING",
            errorMessage: "Compute Agent is offline.",
        });
    });
});

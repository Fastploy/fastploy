import { appDeployment, fakeApi, LINK, run, stackSummary, tempRepository, testContext } from "../cli-test.fixture";
import { deployCancel } from "./deploy-cancel";

function setup(routes: Record<string, unknown>) {
    const repository = tempRepository(LINK);
    const server = fakeApi({ "GET /api/v1/environments/environment/stack": stackSummary(), ...routes });
    return { server, context: testContext({ cwd: repository.root, fetch: server.fetch }) };
}

describe("fastploy deploy cancel", () => {
    it("cancels the linked Environment's running deployment", async () => {
        const { server, context } = setup({
            "POST /api/v1/stacks/stack/deployments/cancel": { stackDeploymentId: "run-1" },
        });

        const result = await run(deployCancel, context);

        expect(result.text).toBe("Cancelled the deployment of Production. Services keep the version that ran before.");
        expect(result.data).toEqual({ stackDeploymentId: "run-1", status: "CANCELLED" });
        expect(server.calls.at(-1)).toMatchObject({ method: "POST", path: "/api/v1/stacks/stack/deployments/cancel" });
    });

    it("cancels a service's deployment in progress, and says when there is none", async () => {
        const { server, context } = setup({
            "GET /api/v1/apps/app-web/deploy": [
                appDeployment({ deploymentId: "d-2", status: "BUILDING" }),
                appDeployment({ deploymentId: "d-1", status: "DEPLOYED" }),
            ],
            "POST /api/v1/apps/app-web/deploy/d-2/cancel": appDeployment({ deploymentId: "d-2", status: "CANCELLED" }),
        });

        const result = await run(deployCancel, context, "web");

        expect(result.data).toEqual({ service: "web", deploymentId: "d-2", status: "CANCELLED" });
        expect(result.text).toBe("Cancelled the deployment of web. The version that ran before keeps running.");
        expect(server.calls.some(({ path }) => path === "/api/v1/apps/app-web/deploy/d-2/cancel")).toBe(true);

        const idle = setup({
            "GET /api/v1/apps/app-web/deploy": [appDeployment({ deploymentId: "d-1", status: "DEPLOYED" })],
        });
        await expect(run(deployCancel, idle.context, "web")).rejects.toThrow("web has no deployment in progress.");
    });
});

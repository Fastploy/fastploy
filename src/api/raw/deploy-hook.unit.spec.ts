const mocks = vi.hoisted(() => ({
    getByDeployHookId: vi.fn(),
    requestDeploy: vi.fn(),
    deployImage: vi.fn(),
}));
vi.mock("@/server/apps/app.service", () => ({
    default: {
        getByDeployHookId: mocks.getByDeployHookId,
        requestDeploy: mocks.requestDeploy,
        deployImage: mocks.deployImage,
    },
}));
vi.mock("@/server/utils/registration-rate-limit.utils", () => ({ assertRegistrationRateLimit: vi.fn() }));

import { DeploymentFailedException, ServerOfflineException } from "@/shared/model/service.exception.model";
import { deployHook as POST } from "./deploy-hook";

const request = (query: string) => new Request(`http://localhost/api/v1/deploy-hook?id=${query}`, { method: "POST" });

const DEPLOY_HOOK = { trigger: "deploy-hook", triggeredBy: null };

beforeEach(() => vi.resetAllMocks());

it("deploys the webhook's App", async () => {
    mocks.getByDeployHookId.mockResolvedValue({ id: "app-a" });
    mocks.requestDeploy.mockResolvedValue("deployment-1");

    const response = await POST(request("hook-1"));

    expect(await response.json()).toEqual({
        status: "success",
        message: "Deployment started.",
        deploymentId: "deployment-1",
    });
    expect(mocks.requestDeploy).toHaveBeenCalledWith("app-a", true, undefined, undefined, DEPLOY_HOOK);
    expect(mocks.deployImage).not.toHaveBeenCalled();
});

it("rejects an unknown Deploy hook, and a URL without an id, saying what to copy", async () => {
    mocks.getByDeployHookId.mockResolvedValue(undefined);
    const unknown = await POST(request("missing"));
    expect(unknown.status).toBe(404);
    expect(((await unknown.json()) as { message: string }).message).toContain(
        "copy the current one from the App's Settings, Deploy.",
    );
    const withoutId = await POST(new Request("http://localhost/api/v1/deploy-hook", { method: "POST" }));
    expect(withoutId.status).toBe(400);
    expect(((await withoutId.json()) as { message: string }).message).toContain("The URL has no Deploy hook ID.");
    expect(mocks.requestDeploy).not.toHaveBeenCalled();
});

it("deploys the tag it is given as the App's image", async () => {
    const app = { id: "app-a", sourceType: "CONTAINER", containerImageSource: "registry:5000/acme/api:old" };
    mocks.getByDeployHookId.mockResolvedValue(app);
    mocks.deployImage.mockResolvedValue("deployment-2");

    const response = await POST(request("hook-1&tag=v1.2.3"));

    expect(await response.json()).toMatchObject({ deploymentId: "deployment-2" });
    expect(mocks.deployImage).toHaveBeenCalledExactlyOnceWith(app, "v1.2.3", DEPLOY_HOOK);
    expect(mocks.requestDeploy).not.toHaveBeenCalled();
});

it("answers a deploy that cannot succeed with its reason", async () => {
    mocks.getByDeployHookId.mockResolvedValue({ id: "app-a" });
    mocks.requestDeploy.mockRejectedValue(new DeploymentFailedException("There is no Dockerfile on main.", "BUILD"));
    const response = await POST(request("hook-1"));
    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ status: "error", message: "There is no Dockerfile on main." });
});

it("answers 503 while the App's Server is out of reach, saying so", async () => {
    mocks.getByDeployHookId.mockResolvedValue({ id: "app-a" });
    mocks.requestDeploy.mockRejectedValue(new ServerOfflineException("The Server cannot be reached right now."));
    const response = await POST(request("hook-1"));
    expect(response.status).toBe(503);
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(await response.json()).toMatchObject({
        message: "The Server cannot be reached right now. Check that its Servers are online, then try again.",
    });
});

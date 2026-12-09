import githubAppService from "./github-app.service";
import installations from "./github-installation.service";
import service from "./github-webhook.service";

vi.mock("../adapters/db.client", () => ({
    default: {
        client: { gitHubWebhookDelivery: { create: vi.fn(async () => ({ id: "delivery" })), update: vi.fn() } },
    },
}));
vi.mock("./github-app.service", () => ({
    default: {
        getByExternalInstallationId: vi.fn(async () => ({ organizationId: "org-a" })),
        updateInstallationStatus: vi.fn(),
    },
}));
vi.mock("./github-installation.service", () => ({ default: { markRemoved: vi.fn() } }));
vi.mock("../apps/app.service", () => ({ default: {} }));
vi.mock("../stacks/stack.service", () => ({ default: {} }));

describe("GitHub lifecycle webhooks", () => {
    beforeEach(() => vi.clearAllMocks());
    it("records deletion as removal, not suspension", async () => {
        await service.handle({
            deliveryId: "one",
            event: "installation",
            payload: { action: "deleted", installation: { id: 123 } },
        });
        expect(installations.markRemoved).toHaveBeenCalledExactlyOnceWith("123");
        expect(githubAppService.updateInstallationStatus).not.toHaveBeenCalled();
    });
    it.each(["suspend", "unsuspend"])("handles %s without removal", async (action) => {
        await service.handle({
            deliveryId: action,
            event: "installation",
            payload: { action, installation: { id: 123 } },
        });
        expect(githubAppService.updateInstallationStatus).toHaveBeenCalledWith(
            "123",
            action === "suspend" ? expect.any(Date) : null,
            undefined,
        );
        expect(installations.markRemoved).not.toHaveBeenCalled();
    });
    it("records the permissions an owner accepted, such as Deployments", async () => {
        const permissions = { contents: "read", checks: "write", deployments: "write" };
        await service.handle({
            deliveryId: "accepted",
            event: "installation",
            payload: { action: "new_permissions_accepted", installation: { id: 123, permissions } },
        });
        expect(githubAppService.updateInstallationStatus).toHaveBeenCalledWith("123", null, permissions);
    });
});

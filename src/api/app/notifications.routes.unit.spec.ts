const mocks = vi.hoisted(() => ({
    listWebhooks: vi.fn(),
    saveWebhook: vi.fn(),
    deleteWebhook: vi.fn(),
    sendTest: vi.fn(),
    signingSecret: vi.fn(),
    emailSettings: vi.fn(),
    saveEmailSettings: vi.fn(),
    rules: vi.fn(),
    saveRules: vi.fn(),
    projects: vi.fn(),
    resolve: vi.fn(),
}));
vi.mock("@/server/platform/notification.service", () => ({
    default: {
        listWebhooks: mocks.listWebhooks,
        saveWebhook: mocks.saveWebhook,
        deleteWebhook: mocks.deleteWebhook,
        sendTest: mocks.sendTest,
        getSigningSecret: mocks.signingSecret,
    },
}));
vi.mock("@/server/alerts/alert.service", () => ({
    default: { getEmailSettings: mocks.emailSettings, saveEmailSettings: mocks.saveEmailSettings },
}));
vi.mock("@/server/alerts/usage-alert.service", () => ({
    default: { getRules: mocks.rules, saveRules: mocks.saveRules },
}));
vi.mock("@/server/projects/project.service", () => ({ default: { getAll: mocks.projects } }));
vi.mock("@/server/config/platform-config", () => ({ isEmailDeliveryEnabled: () => false }));
vi.mock("@/api/resolvers", () => ({ resolve: mocks.resolve, consumedParams: () => [] }));

import { usageAlertRules } from "@/shared/model/usage-alert.model";
import { appApi, MEMBER } from "./app-api-test.utils";
import { notificationRoutes } from "./notifications.routes";

const webhookId = "5f0c2a8e-8a4b-4d61-9a39-0c4f8e2b7d10";
const webhook = { id: webhookId, name: "Ops", hint: "hooks.slack.com", events: ["alerts"], environmentIds: [] };

beforeEach(() => {
    vi.clearAllMocks();
    mocks.resolve.mockResolvedValue({ rows: { row: { id: webhookId } }, subject: {} });
});

describe("Notifications on /api/app", () => {
    it("reads the page's settings, naming each Environment with its Project", async () => {
        mocks.listWebhooks.mockResolvedValue([webhook]);
        mocks.emailSettings.mockResolvedValue({ organization: true, me: false });
        mocks.rules.mockResolvedValue(usageAlertRules([]));
        mocks.projects.mockResolvedValue([{ name: "Shop", environments: [{ id: "env-1", name: "Production" }] }]);
        const { status, json } = await appApi(notificationRoutes)("GET", "/notifications");
        expect(status).toBe(200);
        expect(json).toMatchObject({
            emailAvailable: false,
            alertEmails: { organization: true, me: false },
            webhooks: [webhook],
            environments: [{ id: "env-1", name: "Shop · Production" }],
        });
        expect(mocks.emailSettings).toHaveBeenCalledWith("org-1", "user-1");
    });

    it("refuses a member, who manages no notifications", async () => {
        const call = appApi(notificationRoutes, MEMBER);
        expect((await call("GET", "/notifications")).status).toBe(403);
        expect((await call("POST", "/alert-email-settings", { body: { organization: true, me: true } })).status).toBe(
            403,
        );
        expect(mocks.saveEmailSettings).not.toHaveBeenCalled();
    });

    it("saves, tests, reveals and deletes a Webhook", async () => {
        const call = appApi(notificationRoutes);
        const body = { name: "Ops", url: "https://hooks.slack.com/x", events: ["alerts"], environmentIds: [] };
        expect((await call("POST", "/notification-webhooks", { body })).status).toBe(200);
        expect(mocks.saveWebhook).toHaveBeenCalledWith("org-1", body);
        expect((await call("POST", "/notification-webhooks", { body: { ...body, events: [] } })).status).toBe(422);

        expect((await call("POST", `/notification-webhooks/${webhookId}/test`)).status).toBe(200);
        expect(mocks.sendTest).toHaveBeenCalledWith("org-1", webhookId);
        mocks.signingSecret.mockResolvedValue("whsec_1");
        expect((await call("POST", `/notification-webhooks/${webhookId}/signing-secret`)).json).toEqual({
            secret: "whsec_1",
        });
        expect((await call("DELETE", `/notification-webhooks/${webhookId}`)).status).toBe(200);
        expect(mocks.deleteWebhook).toHaveBeenCalledWith("org-1", webhookId);
    });

    it("saves Alert emails and usage Alert rules", async () => {
        const call = appApi(notificationRoutes);
        await call("POST", "/alert-email-settings", { body: { organization: false, me: true } });
        expect(mocks.saveEmailSettings).toHaveBeenCalledWith("org-1", "user-1", { organization: false, me: true });
        const rules = usageAlertRules([]);
        expect((await call("POST", "/usage-alert-rules", { body: { rules } })).status).toBe(200);
        expect(mocks.saveRules).toHaveBeenCalledWith("org-1", rules);
    });
});

const mocks = vi.hoisted(() => ({ visible: vi.fn(), setRead: vi.fn(), countUnread: vi.fn() }));
vi.mock("@/server/alerts/alert.service", () => ({
    default: { getVisible: mocks.visible, setRead: mocks.setRead, countUnread: mocks.countUnread },
}));

import { alertsRoutes } from "./alerts.routes";
import { appApi, MEMBER, OWNER } from "./app-api-test.utils";

const openedAt = new Date("2026-12-01T10:00:00Z");
const alert = {
    id: "alert-1",
    kind: "DEPLOYMENT_FAILED",
    subjectName: "web (Shop · Production)",
    path: "/p-1/env-1/app-1",
    detail: "The rollout failed.",
    appId: "app-1",
    openedAt,
    resolvedAt: null,
    read: false,
};

beforeEach(() => vi.clearAllMocks());

describe("Alerts on /api/app", () => {
    it("lists the Alerts the signed-in person sees, with dates as ISO strings", async () => {
        mocks.visible.mockResolvedValue([alert]);
        const { status, json } = await appApi(alertsRoutes, MEMBER)("GET", "/alerts");
        expect(status).toBe(200);
        expect(json).toEqual([{ ...alert, openedAt: openedAt.toISOString() }]);
        expect(mocks.visible).toHaveBeenCalledWith(MEMBER);
    });

    it("marks Alerts read for the person and answers their new unread count", async () => {
        mocks.countUnread.mockResolvedValue(2);
        const { status, json } = await appApi(alertsRoutes)("POST", "/alerts/read", {
            body: { alertIds: ["alert-1"], read: true },
        });
        expect(status).toBe(200);
        expect(json).toEqual({ count: 2 });
        expect(mocks.setRead).toHaveBeenCalledWith(OWNER, ["alert-1"], true);
    });

    it("refuses a request without Alerts or with too many, and anyone signed out", async () => {
        const call = appApi(alertsRoutes);
        expect((await call("POST", "/alerts/read", { body: { alertIds: [], read: true } })).status).toBe(422);
        const many = Array.from({ length: 201 }, (_, index) => `alert-${index}`);
        expect((await call("POST", "/alerts/read", { body: { alertIds: many, read: true } })).status).toBe(422);
        expect((await appApi(alertsRoutes, null)("GET", "/alerts")).status).toBe(401);
        expect((await appApi(alertsRoutes, null)("POST", "/alerts/read", { body: {} })).status).toBe(401);
        expect(mocks.setRead).not.toHaveBeenCalled();
    });
});

const mocks = vi.hoisted(() => ({ get: vi.fn(), status: vi.fn(), fulfill: vi.fn(), resolve: vi.fn() }));
vi.mock("@/api/resolvers", () => ({ resolve: mocks.resolve }));
vi.mock("@/api/authorize", () => ({ authorize: vi.fn(), requireOperator: vi.fn() }));
vi.mock("@/server/apps/variable-request.service", () => ({
    default: { get: mocks.get, status: mocks.status, fulfill: mocks.fulfill },
}));

import { appRoutesUnderTest, TEST_SESSION } from "./app-routes-test.utils";
import { variableRequestsRoutes } from "./variable-requests.routes";

const status = {
    id: "r-1",
    url: "/variable-requests/r-1",
    names: ["KEY"],
    set: [],
    expiresAt: new Date("2026-12-05T10:00:00Z"),
    completedAt: null,
    expired: false,
};
const request = (patch = {}) => ({
    id: "r-1",
    appId: "app-web",
    preview: false,
    note: "for checkout",
    requestedBy: { email: "agent@example.test" },
    app: { name: "web" },
    environment: { name: "Production", project: { name: "Shop" } },
    ...patch,
});
const member = {
    ...TEST_SESSION,
    organizationRole: "member",
    userGroup: { roleProjectPermissions: [] } as never,
};

beforeEach(() => {
    vi.clearAllMocks();
    mocks.resolve.mockResolvedValue({ rows: {}, subject: {} });
    mocks.status.mockResolvedValue(status);
});

describe("variable request routes", () => {
    it("says where the values go and who asks, for an admin who may set them", async () => {
        mocks.get.mockResolvedValue(request());
        const call = appRoutesUnderTest(variableRequestsRoutes);
        const { status: code, body } = await call("GET", "/variable-requests/r-1");
        expect(code).toBe(200);
        expect(body).toEqual({
            projectName: "Shop",
            destination: "Variables of web in Shop / Production",
            requestedBy: "agent@example.test",
            note: "for checkout",
            canWrite: true,
            status: { ...status, expiresAt: "2026-12-05T10:00:00.000Z" },
        });
        expect(mocks.get).toHaveBeenCalledWith("org-1", "r-1");
    });

    it("names Preview and shared destinations, and refuses a member the shared ones", async () => {
        const call = appRoutesUnderTest(variableRequestsRoutes, member);
        mocks.get.mockResolvedValue(request({ preview: true, requestedBy: null, note: null }));
        expect((await call("GET", "/variable-requests/r-1")).body).toMatchObject({
            destination: "Preview variables of web in Shop / Production",
            requestedBy: null,
            canWrite: false,
        });
        mocks.get.mockResolvedValue(request({ appId: null, app: null }));
        expect((await call("GET", "/variable-requests/r-1")).body).toMatchObject({
            destination: "Shared variables of Shop / Production",
            canWrite: false,
        });
    });

    it("stores the values entered and answers what is set now", async () => {
        mocks.fulfill.mockResolvedValue({ ...status, set: ["KEY"] });
        const call = appRoutesUnderTest(variableRequestsRoutes);
        const { status: code, body } = await call("POST", "/variable-requests/r-1/fulfil", { values: { KEY: "v" } });
        expect(code).toBe(200);
        expect(body).toMatchObject({ set: ["KEY"] });
        expect(mocks.fulfill).toHaveBeenCalledWith("org-1", "r-1", { KEY: "v" });
        expect((await call("POST", "/variable-requests/r-1/fulfil", { values: { "bad name": "v" } })).status).toBe(422);
    });
});

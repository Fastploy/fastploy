import { createTestApp } from "@/__tests__/app-test.utils";

const mocks = vi.hoisted(() => ({ identity: vi.fn(), appAccess: vi.fn(), authorize: vi.fn(), app: vi.fn() }));
vi.mock("@/server/utils/requester-identity.utils", () => ({ getIdentityFromApiKeyHeader: mocks.identity }));
vi.mock("@/api/v1/app/app-access", () => ({ requireApiAppAccess: mocks.appAccess }));
vi.mock("@/api/resolvers", () => ({
    resolve: async () => ({ rows: { app: await mocks.appAccess() }, subject: {} }),
}));
vi.mock("@/api/authorize", () => ({ authorize: mocks.authorize, requireOperator: vi.fn() }));
vi.mock("@/server/apps/app.service", () => ({ default: { getExtendedForExecution: mocks.app } }));
vi.mock("@/server/platform/param.service", () => ({
    default: { getBoolean: vi.fn() },
    ParamService: { API_OPEN_API_SPEC_ENABLED: "apiOpenApiSpecEnabled" },
}));

import { handleApiV1Request as handle } from "../../api-index";
import { withApiKey } from "../../api-test.utils";

const handleApiV1Request = (request: Request) => handle(withApiKey(request));

const identity = { type: "apiKey", session: { organizationId: "org-1" } };
const connection = () => handleApiV1Request(new Request("http://localhost/api/v1/apps/app-db/tunnel/connection"));

beforeEach(() => {
    vi.clearAllMocks();
    mocks.identity.mockResolvedValue(identity);
    mocks.appAccess.mockResolvedValue({ id: "app-db" });
});

it("hands a deploy key the database's settings for a client on 127.0.0.1", async () => {
    mocks.app.mockResolvedValue(
        createTestApp({
            appType: "POSTGRES",
            variables: { POSTGRES_USER: "app", POSTGRES_PASSWORD: "p@ss", POSTGRES_DB: "shop" },
            appPorts: [{ port: 5432, protocol: "TCP" }],
        } as never),
    );
    const response = await connection();
    await expect(response.json()).resolves.toEqual({
        appType: "POSTGRES",
        url: "postgresql://app:p%40ss@127.0.0.1:5432/shop",
        username: "app",
        password: "p@ss",
        database: "shop",
    });
    expect(mocks.appAccess).toHaveBeenCalledWith(identity, "app-db", "deploy");
    expect(mocks.app).toHaveBeenCalledWith("app-db");
});

it("refuses an App that is not a database", async () => {
    mocks.app.mockResolvedValue(createTestApp({ name: "web" }));
    const response = await connection();
    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toMatchObject({ detail: "web is not a database." });
});

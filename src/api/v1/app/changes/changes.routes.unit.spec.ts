const mocks = vi.hoisted(() => ({
    identity: vi.fn(),
    appAccess: vi.fn(),
    authorize: vi.fn(),
    list: vi.fn(),
    discard: vi.fn(),
}));
vi.mock("@/server/utils/requester-identity.utils", () => ({ getIdentityFromApiKeyHeader: mocks.identity }));
vi.mock("@/api/resolvers", () => ({
    resolve: async () => ({ rows: { app: await mocks.appAccess() }, subject: {} }),
}));
vi.mock("@/api/authorize", () => ({ authorize: mocks.authorize, requireOperator: vi.fn() }));
vi.mock("@/server/apps/staged-changes.service", () => ({ default: { list: mocks.list, discard: mocks.discard } }));
vi.mock("@/server/platform/param.service", () => ({
    default: { getBoolean: vi.fn() },
    ParamService: { API_OPEN_API_SPEC_ENABLED: "apiOpenApiSpecEnabled" },
}));

import { ForbiddenException, ServiceException } from "@/shared/model/service.exception.model";
import { handleApiV1Request as handle } from "../../api-index";
import { withApiKey } from "../../api-test.utils";

const handleApiV1Request = (request: Request) => handle(withApiKey(request));

const call = (method: string, path: string, body?: unknown) =>
    handleApiV1Request(
        new Request(`http://localhost/api/v1${path}`, {
            method,
            headers: body === undefined ? {} : { "content-type": "application/json" },
            body: body === undefined ? undefined : JSON.stringify(body),
        }),
    );
const identity = { type: "apiKey", session: { organizationId: "org-1" } };
const cpu = {
    key: "setting:cpuLimit",
    label: "CPU cap",
    kind: "changed",
    before: "0.5 cores",
    after: "1 cores",
    discardable: true,
    destructive: false,
};

beforeEach(() => {
    vi.clearAllMocks();
    mocks.identity.mockResolvedValue(identity);
    mocks.appAccess.mockResolvedValue({ id: "app-web", environmentId: "env-1" });
});

it("lists an App's pending changes to anyone who may read it", async () => {
    mocks.list.mockResolvedValue({ "app-web": [cpu] });

    const response = await call("GET", "/apps/app-web/changes");

    await expect(response.json()).resolves.toEqual({ changes: [cpu] });
    expect(mocks.authorize).toHaveBeenCalledWith(
        identity,
        expect.objectContaining({ resource: "app", level: "read" }),
        {},
    );
    expect(mocks.list).toHaveBeenCalledWith("org-1", "env-1", ["app-web"]);
});

it("lists none for an App that never deployed", async () => {
    mocks.list.mockResolvedValue({});
    await expect((await call("GET", "/apps/app-web/changes")).json()).resolves.toEqual({ changes: [] });
});

it("discards the named changes, or all of them, with write access", async () => {
    mocks.discard.mockResolvedValue([]);

    const response = await call("POST", "/apps/app-web/changes/discard", { keys: ["setting:cpuLimit"] });

    await expect(response.json()).resolves.toEqual({ changes: [] });
    expect(mocks.authorize).toHaveBeenCalledWith(
        identity,
        expect.objectContaining({ resource: "app", level: "write" }),
        {},
    );
    expect(mocks.discard).toHaveBeenCalledWith("org-1", "app-web", ["setting:cpuLimit"]);
    await call("POST", "/apps/app-web/changes/discard", {});
    expect(mocks.discard).toHaveBeenLastCalledWith("org-1", "app-web", undefined);
});

it("answers 400 for a change it cannot discard and 403 without write access", async () => {
    mocks.discard.mockRejectedValue(new ServiceException("Can't discard volume:v1"));
    expect((await call("POST", "/apps/app-web/changes/discard", { keys: ["volume:v1"] })).status).toBe(400);
    mocks.appAccess.mockRejectedValue(new ForbiddenException("You don't have access to this."));
    expect((await call("POST", "/apps/app-web/changes/discard", {})).status).toBe(403);
    expect((await call("POST", "/apps/app-web/changes/discard", { keys: [] })).status).toBe(422);
});

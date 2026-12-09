const mocks = vi.hoisted(() => ({
    identity: vi.fn(),
    getAll: vi.fn(),
    getByIdOrUndefined: vi.fn(),
    deleteById: vi.fn(),
}));
vi.mock("@/server/utils/requester-identity.utils", () => ({ getIdentityFromApiKeyHeader: mocks.identity }));
vi.mock("@/server/projects/project.service", () => ({
    default: { getAll: mocks.getAll, getByIdOrUndefined: mocks.getByIdOrUndefined, deleteById: mocks.deleteById },
}));
vi.mock("@/server/platform/param.service", () => ({
    default: { getBoolean: vi.fn() },
    ParamService: { API_OPEN_API_SPEC_ENABLED: "apiOpenApiSpecEnabled" },
}));

import { handleApiV1Request as handle } from "../api-index";
import { withApiKey } from "../api-test.utils";

const handleApiV1Request = (request: Request) => handle(withApiKey(request));

const project = (id: string, deletionRequestedAt: Date | null) => ({
    id,
    name: "Fastploy E2E Lab",
    organizationId: "org-1",
    deletionRequestedAt,
    deletionAppCount: null,
    deletionError: null,
    createdAt: new Date(0),
    updatedAt: new Date(0),
});

beforeEach(() => {
    vi.clearAllMocks();
    mocks.identity.mockResolvedValue({
        type: "apiKey",
        session: { organizationId: "org-1", organizationRole: "owner" },
    });
});

describe("GET /projects", () => {
    it("leaves out Projects being deleted, so the CLI's name lookup finds the live one", async () => {
        mocks.getAll.mockResolvedValue([project("old", new Date(0)), project("new", null)]);

        const response = await handleApiV1Request(new Request("http://localhost/api/v1/projects"));

        expect(response.status).toBe(200);
        expect((await response.json()).map(({ id }: { id: string }) => id)).toEqual(["new"]);
    });
});

describe("DELETE /projects/:id", () => {
    const remove = (query: string) =>
        handleApiV1Request(new Request(`http://localhost/api/v1/projects/p-1?${query}`, { method: "DELETE" }));

    it("takes last Backups unless asked to delete without them", async () => {
        mocks.getByIdOrUndefined.mockResolvedValue(project("p-1", null));

        await remove("confirmationName=Lab");
        await remove("confirmationName=Lab&withoutLastBackup=true");

        expect(mocks.deleteById.mock.calls).toEqual([
            ["org-1", "p-1", "Lab", false],
            ["org-1", "p-1", "Lab", true],
        ]);
    });
});

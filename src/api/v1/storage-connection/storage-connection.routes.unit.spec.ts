const mocks = vi.hoisted(() => ({ identity: vi.fn(), getAll: vi.fn(), usage: vi.fn(), computes: vi.fn() }));
vi.mock("@/server/utils/requester-identity.utils", () => ({ getIdentityFromApiKeyHeader: mocks.identity }));
vi.mock("@/server/connections/object-storage-connection.service", () => ({ default: { getAll: mocks.getAll } }));
vi.mock("@/server/connections/fastploy-backups.service", () => ({ default: { usage: mocks.usage } }));
vi.mock("@/server/compute/compute-storage-usage.service", () => ({ default: { forOrganization: mocks.computes } }));
vi.mock("@/server/platform/param.service", () => ({
    default: { getBoolean: vi.fn() },
    ParamService: { API_OPEN_API_SPEC_ENABLED: "apiOpenApiSpecEnabled" },
}));

import { handleApiV1Request as handle } from "../api-index";
import { withApiKey } from "../api-test.utils";

const handleApiV1Request = (request: Request) => handle(withApiKey(request));

const list = async () => (await handleApiV1Request(new Request("http://localhost/api/v1/storage-connections"))).json();

beforeEach(() => {
    vi.clearAllMocks();
    mocks.identity.mockResolvedValue({
        type: "apiKey",
        session: { organizationId: "org-1", organizationRole: "member" },
    });
    mocks.computes.mockResolvedValue([]);
});

it("names where backups can go, and which one they go to when the file names none", async () => {
    mocks.getAll.mockResolvedValue([
        { id: "fastploy", name: "Fastploy Backups", managed: true },
        { id: "r2-id", name: "r2", managed: false },
    ]);
    mocks.usage.mockResolvedValue({ usedBytes: 1024, allowanceBytes: 10 * 1024 ** 3 });
    await expect(list()).resolves.toEqual([
        {
            name: "Fastploy Backups",
            kind: "fastploy",
            default: true,
            usage: { usedBytes: 1024, allowanceBytes: 10 * 1024 ** 3 },
            computes: [],
        },
        { name: "r2", kind: "own", default: false, computes: [] },
    ]);
    expect(mocks.getAll).toHaveBeenCalledWith("org-1");
    expect(mocks.usage).toHaveBeenCalledWith("org-1");

    mocks.getAll.mockResolvedValue([{ id: "r2-id", name: "r2", managed: false }]);
    mocks.usage.mockClear();
    await expect(list()).resolves.toEqual([{ name: "r2", kind: "own", default: true, computes: [] }]);
    expect(mocks.usage).not.toHaveBeenCalled();
});

it("shows what each Compute keeps in each storage, from the latest daily listing", async () => {
    mocks.getAll.mockResolvedValue([
        { id: "fastploy", name: "Fastploy Backups", managed: true },
        { id: "r2-id", name: "r2", managed: false },
    ]);
    mocks.usage.mockResolvedValue({ usedBytes: 0, allowanceBytes: 1 });
    const measuredAt = new Date("2026-12-07T06:00:00Z");
    mocks.computes.mockResolvedValue([
        { computeName: "eu", storageConnectionId: null, imagesBytes: 5, walBytes: 7, measuredAt },
        { computeName: "eu", storageConnectionId: "r2-id", imagesBytes: 0, walBytes: 3, measuredAt },
    ]);
    const [fastploy, own] = (await list()) as { computes: unknown[] }[];
    expect(fastploy?.computes).toEqual([
        { name: "eu", imagesBytes: 5, continuousBackupsBytes: 7, measuredAt: measuredAt.toISOString() },
    ]);
    expect(own?.computes).toEqual([
        { name: "eu", imagesBytes: 0, continuousBackupsBytes: 3, measuredAt: measuredAt.toISOString() },
    ]);
    expect(mocks.computes).toHaveBeenCalledWith("org-1");
});

const mocks = vi.hoisted(() => ({
    count: vi.fn(),
    updateMany: vi.fn(),
    createForCli: vi.fn(),
    findUnique: vi.fn(),
    deleteMany: vi.fn(),
}));
vi.mock("@/server/adapters/db.client", () => ({
    default: {
        client: {
            project: { count: mocks.count },
            cliDeviceAuthorization: {
                updateMany: mocks.updateMany,
                findUnique: mocks.findUnique,
                deleteMany: mocks.deleteMany,
            },
        },
    },
}));
vi.mock("./rest-api-key.service", () => ({ default: { createForCli: mocks.createForCli } }));

import cliDeviceAuthorizationService, { normalizeUserCode } from "./cli-device-authorization.service";

describe("cliDeviceAuthorizationService", () => {
    beforeEach(() => vi.clearAllMocks());

    it("reads a typed code whatever its case, spacing or dash", () => {
        expect(normalizeUserCode("bcdf ghjk")).toBe("BCDF-GHJK");
        expect(normalizeUserCode("BCDF-GHJK")).toBe("BCDF-GHJK");
        expect(normalizeUserCode("BCD")).toBe("");
    });

    it("refuses Projects of another Organization before approving", async () => {
        mocks.count.mockResolvedValue(0);
        await expect(
            cliDeviceAuthorizationService.approve("BCDF-GHJK", "u-1", "org-1", { role: "FULL", projectIds: ["x"] }),
        ).rejects.toThrow("Choose Projects of this Organization.");
        expect(mocks.updateMany).not.toHaveBeenCalled();
    });

    it("issues nothing when another poll already took the approved key", async () => {
        mocks.findUnique.mockResolvedValue({
            id: "d-1",
            status: "APPROVED",
            expiresAt: new Date(Date.now() + 60_000),
            userId: "u-1",
            organizationId: "org-1",
            user: { email: "a@b.test" },
        });
        mocks.deleteMany.mockResolvedValue({ count: 0 });

        await expect(cliDeviceAuthorizationService.poll("code")).resolves.toEqual({ status: "invalid_grant" });
        expect(mocks.createForCli).not.toHaveBeenCalled();
    });
});

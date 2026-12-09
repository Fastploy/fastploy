const { findMany, findFirst } = vi.hoisted(() => ({
    findMany: vi.fn(),
    findFirst: vi.fn(),
}));
vi.mock("../adapters/db.client", () => ({
    default: {
        client: {
            compute: { findMany, findFirst },
        },
    },
}));

import computeService from "./compute.service";

describe("ComputeService authoritative reads", () => {
    beforeEach(() => vi.clearAllMocks());

    it("reads the organization Compute list from the DB on every request", async () => {
        findMany.mockResolvedValueOnce([{ id: "deleted-compute" }]).mockResolvedValueOnce([]);

        await expect(computeService.getAllForOrganization("organization-1")).resolves.toEqual([
            { id: "deleted-compute" },
        ]);
        await expect(computeService.getAllForOrganization("organization-1")).resolves.toEqual([]);

        expect(findMany).toHaveBeenCalledTimes(2);
        expect(findMany).toHaveBeenCalledWith({
            where: { organizationId: "organization-1" },
            omit: { agentCredentialHash: true },
            orderBy: { createdAt: "asc" },
        });
    });

    it("does not retain a deleted Compute authorization record", async () => {
        findFirst.mockResolvedValueOnce({ id: "compute-1" }).mockResolvedValueOnce(null);

        await expect(computeService.getByIdForOrganization("organization-1", "compute-1")).resolves.toEqual({
            id: "compute-1",
        });
        await expect(computeService.getByIdForOrganization("organization-1", "compute-1")).resolves.toBeNull();

        expect(findFirst).toHaveBeenCalledTimes(2);
        expect(findFirst).toHaveBeenCalledWith({
            where: { id: "compute-1", organizationId: "organization-1" },
        });
    });
});

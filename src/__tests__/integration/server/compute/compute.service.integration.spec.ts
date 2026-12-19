vi.mock("@/server/adapters/cloudflare-dns.adapter", () => ({
    default: {
        syncRecords: vi.fn().mockResolvedValue(undefined),
        recordValues: vi.fn().mockResolvedValue([]),
        deleteRecords: vi.fn().mockResolvedValue(undefined),
        deleteRecordsByComment: vi.fn().mockResolvedValue(undefined),
    },
}));

import {
    createPrismaTestContext,
    createTestOrganizationAndCompute,
    createTestProjectAndEnvironment,
} from "@/__tests__/prisma-test.utils";
import computeService from "@/server/compute/compute.service";
import computeDecommissionService from "@/server/compute/compute-decommission.service";

describe("compute service", () => {
    const ctx = createPrismaTestContext("compute-service");

    it("creates a generation 2 Compute that waits for its first Server", async () => {
        const organization = await ctx.getDataAccess().client.organization.create({
            data: {
                id: crypto.randomUUID(),
                name: "Agent Organization",
                slug: `agent-${crypto.randomUUID()}`,
                createdAt: new Date(),
            },
        });
        const compute = await computeService.create(organization.id, "Agent Compute");
        expect(compute).toMatchObject({ generation: 2, status: "CONNECTING", agentCredentialHash: null });
    });

    it("cancels unused setup and invalidates its registration code", async () => {
        const { organization } = await createTestOrganizationAndCompute("cancel-draft");
        const compute = await computeService.create(organization.id, "Unused setup");
        const db = ctx.getDataAccess().client;
        await db.computeRegistrationToken.create({
            data: { computeId: compute.id, tokenHash: "unused-token-hash", expiresAt: new Date(Date.now() + 60000) },
        });
        expect(await computeDecommissionService.getRemovalContext(organization.id, compute.id)).toEqual({
            kind: "DRAFT",
            environmentCount: 0,
            backupsKeptUntil: null,
        });
        expect(
            await computeDecommissionService.requestCompute(
                organization.id,
                compute.id,
                compute.name,
                "CANCEL_SETUP",
                false,
            ),
        ).toEqual({ deleted: true });
        expect(await db.compute.findUnique({ where: { id: compute.id } })).toBeNull();
        expect(await db.computeRegistrationToken.count({ where: { computeId: compute.id } })).toBe(0);
        expect(await db.computeNodeCleanupTask.count()).toBe(0);
    });

    it("requires the exact Compute name before removal", async () => {
        const { organization, compute } = await createTestOrganizationAndCompute("remove-confirmation");

        await expect(
            computeDecommissionService.deleteByIdForOrganization(organization.id, compute.id, "wrong name"),
        ).rejects.toThrow("Enter the Compute name exactly to confirm removal.");

        await expect(
            ctx.getDataAccess().client.compute.findUnique({ where: { id: compute.id } }),
        ).resolves.not.toBeNull();
    });

    it("keeps a Compute connected while Projects still use it", async () => {
        const { organization, compute } = await createTestOrganizationAndCompute("remove-in-use");
        await createTestProjectAndEnvironment("Production", organization.id, compute.id);

        await expect(
            computeDecommissionService.deleteByIdForOrganization(organization.id, compute.id, compute.name),
        ).rejects.toThrow("Move or remove this Compute's Environments before removing the Compute.");

        await expect(
            ctx.getDataAccess().client.compute.findUnique({ where: { id: compute.id } }),
        ).resolves.not.toBeNull();
    });

    it("removes an unused Compute after exact confirmation", async () => {
        const { organization, compute } = await createTestOrganizationAndCompute("remove-unused");

        await expect(
            computeDecommissionService.deleteByIdForOrganization(organization.id, compute.id, compute.name),
        ).resolves.toBe(true);

        await expect(ctx.getDataAccess().client.compute.findUnique({ where: { id: compute.id } })).resolves.toBeNull();
    });

    it("never takes a Compute being decommissioned back to connected, ready or unreachable from the background", async () => {
        const { compute } = await createTestOrganizationAndCompute("decommissioning-status");
        const db = ctx.getDataAccess().client;
        await db.compute.update({ where: { id: compute.id }, data: { status: "DECOMMISSIONING" } });
        for (const status of ["READY", "UNREACHABLE", "CONNECTING"] as const) {
            await computeService.updateStatusSystem(compute.id, status);
            expect((await db.compute.findUniqueOrThrow({ where: { id: compute.id } })).status).toBe("DECOMMISSIONING");
        }
        await db.compute.update({ where: { id: compute.id }, data: { status: "CONNECTING" } });
        await computeService.updateStatusSystem(compute.id, "READY");
        expect((await db.compute.findUniqueOrThrow({ where: { id: compute.id } })).status).toBe("READY");
    });
});

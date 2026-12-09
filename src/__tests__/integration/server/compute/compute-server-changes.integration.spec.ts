import { connectionsIdleInTransaction } from "@/__tests__/pg-activity.utils";
import { createPrismaTestContext, createTestOrganizationAndCompute } from "@/__tests__/prisma-test.utils";
import dataAccess from "@/server/adapters/db.client";
import computeDecommissionService from "@/server/compute/compute-decommission.service";
import computeServerService from "@/server/compute/compute-server.service";
import { required } from "@/shared/utils/required.utils";

describe("Changes to a Compute's Servers with PostgreSQL", () => {
    createPrismaTestContext("compute-server-changes");

    beforeEach(() => {
        process.env.BETTER_AUTH_SECRET = "compute-server-changes-secret";
    });

    afterEach(() => vi.restoreAllMocks());

    async function twoServerCompute() {
        const { organization, compute } = await createTestOrganizationAndCompute("server-changes");
        const credentials: Record<string, { id: string; computeId: string }> = {};
        for (const [index, name] of ["server-a", "server-b"].entries()) {
            const id = crypto.randomUUID();
            credentials[name] = { id, computeId: compute.id };
            await dataAccess.client.computeNode.create({
                data: {
                    id,
                    computeId: compute.id,
                    name,
                    privateIp: `10.206.140.${index + 1}`,
                    networkInterface: "wg0",
                    agentCredentialHash: crypto.randomUUID(),
                    status: "ACTIVE",
                    roles: ["general", "ingress"],
                },
            });
        }
        return { organization, compute, credentials };
    }

    it("removes only one of the last two Apps Servers when both are asked for at the same time", async () => {
        const { organization, compute } = await twoServerCompute();

        const results = await Promise.allSettled([
            computeDecommissionService.requestNode(organization.id, compute.id, "server-a", false),
            computeDecommissionService.requestNode(organization.id, compute.id, "server-b", false),
        ]);

        expect(results.filter(({ status }) => status === "fulfilled")).toHaveLength(1);
        expect(results.find(({ status }) => status === "rejected")).toMatchObject({
            reason: expect.objectContaining({ message: "Keep at least one Server with the Apps role." }),
        });
        const leaving = await dataAccess.client.computeNode.count({
            where: { computeId: compute.id, status: "DECOMMISSIONING" },
        });
        expect(leaving).toBe(1);
        // The removal drains first: its task waits in DRAIN, which no Agent leases.
        expect(await dataAccess.client.computeNodeCleanupTask.findMany({ select: { mode: true } })).toEqual([
            { mode: "DRAIN" },
        ]);
    });

    it("asks the Compute whether the Apps can do without a Server with no transaction open", async () => {
        const { organization, compute } = await twoServerCompute();
        const idleWhenAsked: string[][] = [];
        vi.spyOn(computeServerService, "assertAppsCanLeave").mockImplementation(async () => {
            // A stand-in for a check that answers slowly.
            idleWhenAsked.push(await connectionsIdleInTransaction());
        });

        await computeDecommissionService.requestNode(organization.id, compute.id, "server-a", false);

        expect(idleWhenAsked).toEqual([[]]);
        const node = await dataAccess.client.computeNode.findFirstOrThrow({ where: { name: "server-a" } });
        expect(node.status).toBe("DECOMMISSIONING");
        expect(await dataAccess.client.lease.count()).toBe(0);
    });

    it("leases a Server's cleanup once when its Agent asks twice at the same time, and another's alongside", async () => {
        const { compute, credentials } = await twoServerCompute();
        const nodes = await dataAccess.client.computeNode.findMany({ where: { computeId: compute.id } });
        await dataAccess.client.computeNodeCleanupTask.createMany({
            data: nodes.map((node) => ({ nodeId: node.id, mode: "UNINSTALL", status: "PENDING" })),
        });

        const leases = await Promise.all([
            computeDecommissionService.leaseTaskFor(required(credentials["server-a"])),
            computeDecommissionService.leaseTaskFor(required(credentials["server-a"])),
            computeDecommissionService.leaseTaskFor(required(credentials["server-b"])),
        ]);

        expect(leases.filter(Boolean)).toHaveLength(2);
        expect(await dataAccess.client.computeNodeCleanupTask.count({ where: { status: "RUNNING" } })).toBe(2);
    });
});

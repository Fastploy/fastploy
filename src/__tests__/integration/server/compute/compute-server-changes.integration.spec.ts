import { connectionsIdleInTransaction } from "@/__tests__/pg-activity.utils";
import {
    createPrismaTestContext,
    createTestOrganizationAndCompute,
    createTestProjectAndEnvironment,
} from "@/__tests__/prisma-test.utils";
import dataAccess from "@/server/adapters/db.client";
import agentSessionService from "@/server/compute/agent-session.service";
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

    describe("forgetting a Server", () => {
        const minutesAgo = (minutes: number) => new Date(Date.now() - minutes * 60_000);

        beforeEach(() => {
            // As of a control plane that has run long enough to call a quiet Server offline.
            vi.spyOn(process, "uptime").mockReturnValue(3600);
        });

        async function serverOf(computeId: string, name: string, lastSeenAt: Date) {
            return dataAccess.client.computeNode.create({
                data: {
                    computeId,
                    name,
                    privateIp: `10.206.141.${Number(name.slice(-1))}`,
                    networkInterface: "wg0",
                    agentCredentialHash: crypto.randomUUID(),
                    status: "ACTIVE",
                    roles: ["general", "ingress"],
                    lastSeenAt,
                },
            });
        }

        it("forgets a Compute's last Server once it is offline and holds nothing, and empties its DNS", async () => {
            const { organization, compute } = await createTestOrganizationAndCompute("last-server");
            await dataAccess.client.compute.update({
                where: { id: compute.id },
                data: { entranceAddresses: ["198.51.100.7"] },
            });
            const node = await serverOf(compute.id, "last-1", minutesAgo(1));
            const forget = () => computeDecommissionService.forgetNode(organization.id, compute.id, "last-1", "last-1");

            await expect(forget()).rejects.toThrow("Fastploy heard from last-1 in the last 5 minutes.");
            expect(await computeServerService.getServerInfo(compute.id)).toEqual([
                expect.objectContaining({ name: "last-1", forgettable: false }),
            ]);

            await dataAccess.client.computeNode.update({
                where: { id: node.id },
                data: { lastSeenAt: minutesAgo(10) },
            });
            await expect(
                computeDecommissionService.requestNode(organization.id, compute.id, "last-1", false),
            ).rejects.toThrow("Keep at least one Server with the Apps role.");
            expect(await computeServerService.getServerInfo(compute.id)).toEqual([
                expect.objectContaining({ name: "last-1", connected: false, lost: false, forgettable: true }),
            ]);
            // Never declared lost, so nothing moves: only deleting works.
            await dataAccess.client.workloadOwnership.create({
                data: { workload: "cron:job-1", serverId: node.id, epoch: 1 },
            });
            await expect(forget()).rejects.toThrow(
                "last-1 still owns a Cron job. Delete it first, then forget last-1.",
            );
            await dataAccess.client.workloadOwnership.deleteMany();
            const { project, environment } = await createTestProjectAndEnvironment(
                "last-server",
                organization.id,
                compute.id,
            );
            const app = await dataAccess.client.app.create({
                data: { name: "notes", projectId: project.id, environmentId: environment.id },
            });
            const volume = await dataAccess.client.appVolume.create({
                data: { appId: app.id, containerMountPath: "/data", size: 1024, serverId: node.id, state: "READY" },
            });
            await expect(forget()).rejects.toThrow(
                "The Volumes of notes are on last-1. Delete that App or its Volumes first, then forget last-1.",
            );
            expect(await dataAccess.client.appVolume.findUnique({ where: { id: volume.id } })).toMatchObject({
                serverId: node.id,
                state: "READY",
            });
            await dataAccess.client.appVolume.delete({ where: { id: volume.id } });

            await forget();

            expect(await dataAccess.client.computeNode.count({ where: { computeId: compute.id } })).toBe(0);
            expect(await dataAccess.client.compute.findUnique({ where: { id: compute.id } })).toMatchObject({
                entranceAddresses: [],
            });
        });

        it("forgets no Server while every one of the Compute is offline at once", async () => {
            const { organization, compute } = await createTestOrganizationAndCompute("outage");
            await serverOf(compute.id, "outage-1", minutesAgo(10));
            await serverOf(compute.id, "outage-2", minutesAgo(10));

            await expect(
                computeDecommissionService.forgetNode(organization.id, compute.id, "outage-1", "outage-1"),
            ).rejects.toThrow("Every Server of this Compute is offline at once");
            expect(await computeServerService.getServerInfo(compute.id)).toEqual([
                expect.objectContaining({ name: "outage-1", forgettable: false }),
                expect.objectContaining({ name: "outage-2", forgettable: false }),
            ]);
        });

        it("keeps a Server that opened a session after it was found offline", async () => {
            const { organization, compute } = await createTestOrganizationAndCompute("reconnected");
            const node = await serverOf(compute.id, "back-1", minutesAgo(10));
            await serverOf(compute.id, "other-2", minutesAgo(1));
            // The Server reconnects just after Fastploy closed its sessions.
            vi.spyOn(agentSessionService, "closeServer").mockImplementation(async () => {
                await dataAccess.client.agentSession.create({
                    data: {
                        id: crypto.randomUUID(),
                        serverId: node.id,
                        gatewayInstance: "gateway-1",
                        gatewayUrl: "http://127.0.0.1:1",
                        protocol: 1,
                        capabilities: [],
                        agentVersion: "1.0.0",
                        connectedAt: new Date(),
                        renewedAt: new Date(),
                    },
                });
            });

            await expect(
                computeDecommissionService.forgetNode(organization.id, compute.id, "back-1", "back-1"),
            ).rejects.toThrow("back-1 connected again, so it was not forgotten.");
            expect(await dataAccess.client.computeNode.count({ where: { id: node.id } })).toBe(1);
        });
    });
});

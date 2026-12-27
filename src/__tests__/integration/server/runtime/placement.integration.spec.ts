import {
    createPrismaTestContext,
    createTestOrganizationAndCompute,
    createTestProjectAndEnvironment,
} from "@/__tests__/prisma-test.utils";
import appService from "@/server/apps/app.service";
import serverStorageService from "@/server/compute/server-storage.service";
import placementService from "@/server/runtime/placement.service";
import { place } from "@/server/runtime/placement.utils";
import type { StorageReport } from "@/server/runtime/volume.utils";

const GB = 1_000_000_000;
/** 100 GiB of free Volume space. */
const room = (): StorageReport => ({
    collectedAt: new Date().toISOString(),
    filesystem: {
        kind: "loop",
        device: "/dev/loop0",
        sizeBytes: 100 * 1024 ** 3,
        usedBytes: 0,
        freeBytes: 100 * 1024 ** 3,
        reflink: true,
        directIo: true,
    },
    error: null,
    volumes: [],
    orphans: [],
    returned: [],
});

describe("placement under the Compute's advisory lock", () => {
    const context = createPrismaTestContext("placement");
    const db = () => context.getDataAccess().client;

    /** A Compute with Servers of 4 CPUs and 4 GB each, connected with the `workloads` capability. */
    async function compute(servers: { name: string; roles?: string[]; connected?: boolean }[]) {
        const { compute, organization } = await createTestOrganizationAndCompute("placement");
        const ids: Record<string, string> = {};
        for (const { name, roles = ["general"], connected = true } of servers) {
            const server = await db().computeNode.create({
                data: {
                    computeId: compute.id,
                    name,
                    status: "ACTIVE",
                    identityPublicKey: `ed25519:${crypto.randomUUID()}`,
                    sealingPublicKey: `age1${crypto.randomUUID()}`,
                    roles,
                    cpuMillis: 4000,
                    memoryBytes: BigInt(4 * GB),
                },
            });
            ids[name] = server.id;
            if (!connected) continue;
            await db().agentSession.create({
                data: {
                    id: crypto.randomUUID(),
                    serverId: server.id,
                    gatewayInstance: "gateway-1",
                    gatewayUrl: "http://127.0.0.1:1",
                    protocol: 1,
                    capabilities: ["workloads", "proxy"],
                    agentVersion: "0.9.0",
                    connectedAt: new Date(),
                    renewedAt: new Date(),
                },
            });
        }
        const { environment, project } = await createTestProjectAndEnvironment(
            "placement",
            organization.id,
            compute.id,
        );
        return { computeId: compute.id, environment, project, ids };
    }

    /** Places one Replica of the App and writes it, in the lock's transaction; its Server, or undefined. */
    const placeOne = (computeId: string, appId: string, environmentId: string) =>
        placementService.withPlacement(computeId, async (transaction, state) => {
            const placement = place(
                await placementService.requestFor(transaction, appId, state),
                state.servers,
                state.replicas,
            );
            if ("refused" in placement) return undefined;
            const id = `r-${crypto.randomUUID().slice(0, 8)}`;
            await transaction.replica.create({ data: { id, appId, environmentId, serverId: placement.serverId } });
            return placement.serverId;
        });

    it("never overbooks a Server when many placements run at once", async () => {
        const { computeId, environment, project, ids } = await compute([
            { name: "a" },
            { name: "b" },
            { name: "builder", roles: ["build"] },
            { name: "offline", connected: false },
        ]);
        const app = await db().app.create({
            data: { name: "web", projectId: project.id, environmentId: environment.id, memoryReservation: 1000 },
        });

        const placed = await Promise.all(Array.from({ length: 12 }, () => placeOne(computeId, app.id, environment.id)));

        // 4 GB per Server, 1 GB per Replica: four on each Apps Server, none on the others, and the rest refused.
        expect(placed.filter((server) => server === undefined)).toHaveLength(4);
        const rows = await db().replica.groupBy({ by: ["serverId"], _count: true });
        expect(Object.fromEntries(rows.map(({ serverId, _count }) => [serverId, _count]))).toEqual({
            [ids.a as string]: 4,
            [ids.b as string]: 4,
        });
    });

    it("asks for an App's reservations and spread, and pins a database to the Server its data is on", async () => {
        const { computeId, environment, project, ids } = await compute([{ name: "a" }, { name: "b" }]);
        const database = await db().app.create({
            data: {
                name: "db",
                projectId: project.id,
                environmentId: environment.id,
                appType: "POSTGRES",
                availabilityMode: "REQUIRE_SPREADING",
                cpuReservation: 250,
            },
        });
        await db().replica.create({
            data: { id: "r-db0001", appId: database.id, environmentId: environment.id, serverId: ids.b as string },
        });

        const request = await placementService.withPlacement(computeId, (transaction, state) =>
            placementService.requestFor(transaction, database.id, state),
        );

        expect(request).toEqual({
            appId: database.id,
            claim: { cpuMillis: 250, memoryBytes: 64 * 1024 * 1024 },
            spread: "REQUIRE_SPREADING",
            priority: "PRODUCTION",
            volumeServerId: ids.b,
            database: true,
            chosenServerId: null,
            entrance: false,
            newVolumeBytes: 0,
            running: true,
        });
    });

    it("places a new database on the Server chosen for it, else on a Database Server, and never on one without the role", async () => {
        const { computeId, environment, project, ids } = await compute([
            { name: "apps" },
            { name: "both", roles: ["general", "database"] },
            { name: "data", roles: ["database"] },
        ]);
        const database = (name: string) =>
            db().app.create({
                data: { name, projectId: project.id, environmentId: environment.id, appType: "POSTGRES" },
            });
        const [automatic, chosen] = [await database("automatic"), await database("chosen")];

        for (const id of Object.values(ids)) await serverStorageService.recordReport(id, room());
        const { automaticId, servers } = await placementService.databaseServers(computeId, {
            cpuReservation: null,
            memoryReservation: null,
            volumeSize: 1024,
        });
        expect(automaticId).toBe(ids.data);
        expect(servers.map(({ name }) => name)).toEqual(["data", "both"]);

        await expect(placementService.chooseDatabaseServer(chosen.id, ids.apps as string)).rejects.toThrow(
            "apps runs no databases. Give it the Databases role first.",
        );
        await placementService.chooseDatabaseServer(chosen.id, ids.both as string);
        expect((await placementService.databaseServerOf(chosen.id)).chosenServerId).toBe(ids.both);
        expect(await placeOne(computeId, automatic.id, environment.id)).toBe(ids.data);
        expect(await placeOne(computeId, chosen.id, environment.id)).toBe(ids.both);
    });

    it("places an App whose public port keeps the client's address only on a Web traffic Server", async () => {
        const { computeId, environment, project, ids } = await compute([
            { name: "a", roles: ["general", "database"] },
            { name: "b", roles: ["general", "database", "ingress"] },
        ]);
        const relay = await db().app.create({
            data: { name: "relay", projectId: project.id, environmentId: environment.id, memoryReservation: 1000 },
        });
        await db().appPublicPort.create({
            data: {
                appId: relay.id,
                computeId,
                port: 7000,
                publicPort: 17000,
                protocol: "UDP",
                keepClientAddress: true,
            },
        });

        const placed = await Promise.all([1, 2].map(() => placeOne(computeId, relay.id, environment.id)));

        // a has the most room after the first, but answers on no public port: both go to b.
        expect(placed).toEqual([ids.b, ids.b]);
    });

    it("refuses a port that keeps the client's address where no Server could answer on it, and saves it otherwise", async () => {
        const { computeId, environment, project, ids } = await compute([
            { name: "a", roles: ["general", "database"] },
            { name: "edge", roles: ["ingress"] },
        ]);
        const relay = await db().app.create({
            data: { name: "relay", projectId: project.id, environmentId: environment.id },
        });
        const kept = { appId: relay.id, port: 7000, protocol: "UDP", keepClientAddress: true };
        const noServer =
            "No Server of this Compute runs Apps and takes web traffic, so nothing would answer on a port that keeps the client's address. Give an Apps Server the Web traffic role on the Compute page, or don't keep the client's address.";

        // a runs Apps without web traffic, edge takes web traffic without Apps: neither answers for a Replica.
        await expect(appService.savePublicPort(kept, db())).rejects.toThrow(noServer);
        // One that does not keep the address answers on edge, forwarded to a's Replica.
        await expect(appService.savePublicPort({ ...kept, keepClientAddress: false }, db())).resolves.toBeDefined();

        await db().computeNode.update({
            where: { id: ids.a as string },
            data: { roles: ["general", "database", "ingress"] },
        });
        const database = await db().app.create({
            data: { name: "db", projectId: project.id, environmentId: environment.id, appType: "POSTGRES" },
        });
        await db().computeNode.create({
            data: {
                computeId,
                name: "b",
                status: "ACTIVE",
                identityPublicKey: `ed25519:${crypto.randomUUID()}`,
                sealingPublicKey: `age1${crypto.randomUUID()}`,
                roles: ["general", "database"],
            },
        });
        const b = await db().computeNode.findFirstOrThrow({ where: { computeId, name: "b" } });
        await db().replica.create({
            data: { id: "r-db0002", appId: database.id, environmentId: environment.id, serverId: b.id },
        });
        // A database keeps its data on b, which takes no web traffic, and cannot move to a.
        await expect(appService.savePublicPort({ ...kept, appId: database.id, port: 5432 }, db())).rejects.toThrow(
            "db keeps its data on b, which takes no web traffic",
        );
        // A movable App is placed on a and moves there by itself.
        await expect(appService.savePublicPort({ ...kept, port: 7001 }, db())).resolves.toBeDefined();
    });
});

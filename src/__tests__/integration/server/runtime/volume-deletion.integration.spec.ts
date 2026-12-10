import { type FakeServer, startFakeAgent } from "@/__tests__/fake-agent.utils";
import { createPrismaTestContext, createTestProjectAndEnvironment } from "@/__tests__/prisma-test.utils";
import agentWorkService from "@/server/compute/agent-work.service";
import serverStorageService from "@/server/compute/server-storage.service";
import type { StorageReport } from "@/server/runtime/volume.utils";
import { nodeWorkSignal } from "@/server/signals/node-work.signal";
import type { AgentWorkItem } from "@/shared/agent-protocol/v1";

const GIB = 1024 * 1024 * 1024;
const NO_ROOM = "a Volume of 3 GB does not fit: the Volumes on this Server already take 3 GB of its 4 GB";

/** A 4 GB volume filesystem holding these 3 GB images. */
function report(images: { id: string; mounted: boolean }[]): StorageReport {
    return {
        collectedAt: new Date().toISOString(),
        filesystem: {
            kind: "loop",
            device: "/dev/loop0",
            sizeBytes: 4 * GIB,
            usedBytes: 0,
            freeBytes: 4 * GIB,
            reflink: true,
            directIo: true,
        },
        error: null,
        volumes: images.map(({ id, mounted }) => ({
            id,
            sizeBytes: 3 * GIB,
            allocatedBytes: GIB,
            snapshots: 0,
            mounted,
        })),
        orphans: [],
        returned: [],
    };
}

/**
 * A deleted App's Volume against PostgreSQL, the real Agent handlers and a FakeAgent whose images take room until they
 * are deleted and cannot be deleted while mounted, as the Agent's image store behaves.
 */
describe("A deleted Volume's image", () => {
    const ctx = createPrismaTestContext("volume-deletion");
    const db = () => ctx.getDataAccess().client;
    let fake: Awaited<ReturnType<typeof startFakeAgent>> | undefined;

    beforeEach(() => {
        vi.stubEnv("BETTER_AUTH_SECRET", "volume-deletion-integration-secret");
        vi.stubEnv("FP_PLATFORM_DOMAIN", "fastploy.test");
        vi.stubEnv("FP_AGENT_GATEWAY_KEY", "volume-deletion-integration-gateway-key-01");
        vi.spyOn(console, "warn").mockImplementation(() => undefined);
    });
    afterEach(async () => {
        await fake?.close();
        vi.unstubAllEnvs();
        vi.restoreAllMocks();
    });

    /** A Server of 4 GB of Volumes, full with an App's 3 GB Volume whose Replica mounts it. */
    async function setup(reported: { mounted: boolean }) {
        fake = await startFakeAgent();
        const [server] = fake.servers;
        if (!server) throw new Error("a Server");
        const { organizationId } = await db().compute.findUniqueOrThrow({ where: { id: fake.computeId } });
        const { project, environment } = await createTestProjectAndEnvironment(
            "volume-deletion",
            organizationId,
            fake.computeId,
        );
        const volume = { containerMountPath: "/data", size: 3 * 1024, imageSize: 3 * 1024, serverId: server.id };
        const old = await db().app.create({
            data: {
                name: "old",
                projectId: project.id,
                environmentId: environment.id,
                appVolumes: { create: { ...volume, state: "READY" } },
            },
            include: { appVolumes: true },
        });
        const handle = old.appVolumes[0]?.handle ?? "";
        await serverStorageService.recordReport(server.id, report([{ id: handle, ...reported }]));
        const agent = { images: new Set([handle]), mounted: true };
        server.answer = (item) => answer(agent, item);
        const createApp = () =>
            db().app.create({
                data: {
                    name: "mysql",
                    projectId: project.id,
                    environmentId: environment.id,
                    appVolumes: { create: { ...volume, containerMountPath: "/var/lib/mysql", state: "CREATING" } },
                },
                include: { appVolumes: true },
            });
        return { server, old, handle, agent, createApp };
    }

    /** The image store's answers: a create fits once the old image is gone, a delete is refused while it is mounted. */
    function answer(agent: { images: Set<string>; mounted: boolean }, item: AgentWorkItem) {
        const { volume } = item.payload as { volume: string };
        if (item.kind === "volume.create") {
            if (agent.images.size > 0) return { state: "FAILED" as const, error: NO_ROOM };
            agent.images.add(volume);
            return { state: "SUCCEEDED" as const };
        }
        if (item.kind === "volume.delete") {
            if (agent.mounted)
                return {
                    state: "FAILED" as const,
                    error: `volume ${volume} is in use: it is mounted at [/run/fastploy/volumes/${volume}]`,
                };
            agent.images.delete(volume);
            return { state: "SUCCEEDED" as const };
        }
        return { state: "SUCCEEDED" as const, data: null };
    }

    const deletes = (server: FakeServer) => server.operations("volume.delete").length;

    it("goes once the Replica that mounted it stopped, and a new App's Volume waiting for its room is made then", async () => {
        const { server, old, handle, agent, createApp } = await setup({ mounted: true });

        await db().app.delete({ where: { id: old.id } });
        const app = await createApp();
        await agentWorkService.deliver(server.id);

        // Its Replica still stops: the Agent would refuse to delete an image it mounts.
        expect(deletes(server)).toBe(0);
        expect(await db().volumeDeletion.count()).toBe(1);

        const signalled = vi.spyOn(nodeWorkSignal, "publish").mockResolvedValue(undefined);
        agent.mounted = false;
        await serverStorageService.recordReport(server.id, report([{ id: handle, mounted: false }]));
        expect(signalled).toHaveBeenCalledWith({ nodeId: server.id });
        await agentWorkService.deliver(server.id);

        expect(deletes(server)).toBe(1);
        expect(await db().volumeDeletion.count()).toBe(0);

        // The Agent reports its images after each operation, which may reach Fastploy after the delete's result.
        signalled.mockClear();
        await serverStorageService.recordReport(server.id, report([]));
        expect(signalled).toHaveBeenCalledWith({ nodeId: server.id });
        await agentWorkService.deliver(server.id);

        expect(await db().appVolume.findFirstOrThrow({ where: { appId: app.id } })).toMatchObject({
            state: "READY",
            stateError: null,
        });
    });

    it("is sent again as soon as its Server reports it unmounted after the Agent refused it as in use", async () => {
        // A report from before its Replica mounted it.
        const { server, old, handle, agent } = await setup({ mounted: false });

        await db().app.delete({ where: { id: old.id } });
        await agentWorkService.deliver(server.id);

        expect(deletes(server)).toBe(1);
        expect(await db().volumeDeletion.count()).toBe(1);

        await agentWorkService.deliver(server.id);
        await serverStorageService.recordReport(server.id, report([{ id: handle, mounted: true }]));
        await agentWorkService.deliver(server.id);

        expect(deletes(server)).toBe(1);

        const signalled = vi.spyOn(nodeWorkSignal, "publish").mockResolvedValue(undefined);
        agent.mounted = false;
        await serverStorageService.recordReport(server.id, report([{ id: handle, mounted: false }]));
        expect(signalled).toHaveBeenCalledWith({ nodeId: server.id });
        await agentWorkService.deliver(server.id);

        expect(deletes(server)).toBe(2);
        expect(await db().volumeDeletion.count()).toBe(0);
    });
});

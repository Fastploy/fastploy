import { type FakeServer, startFakeAgent } from "@/__tests__/fake-agent.utils";
import {
    createPrismaTestContext,
    createTestOrganizationAndCompute,
    createTestProjectAndEnvironment,
} from "@/__tests__/prisma-test.utils";
import agentWorkService from "@/server/compute/agent-work.service";
import controlPlaneReleaseService from "@/server/runtime/control-plane-release.service";
import controlPlaneRestoreService from "@/server/runtime/control-plane-restore.service";
import cronJobPlacementService from "@/server/runtime/cron-job-placement.service";
import workloadDesiredService from "@/server/runtime/workload-desired.service";
import { netConfigZodModel } from "@/shared/agent-protocol/v1/net";
import { type AgentLeaseReport, workloadsDesiredZodModel } from "@/shared/agent-protocol/v1/runtime";

const LOST = { noSession: true, noHandshake: true, outsideProbeFails: true };

/**
 * A control plane restored from an earlier point, against PostgreSQL and the real handlers: a database on another
 * cluster holds every Compute; while held, no Server is sent a workloads or network document, no renewal names a
 * revision and no Cron job moves; each heartbeat adopts the Agent's epochs and generation; once every Server reported,
 * the Compute is released and the documents keep the move made in the lost time, at a generation the Agents take, with
 * the old copy still told it moved.
 */
describe("A restored control plane", () => {
    const ctx = createPrismaTestContext("control-plane-restore");
    const db = () => ctx.getDataAccess().client;
    let fake: Awaited<ReturnType<typeof startFakeAgent>> | undefined;

    beforeEach(() => {
        vi.stubEnv("BETTER_AUTH_SECRET", "control-plane-restore-integration-secret");
        vi.stubEnv("FP_PLATFORM_DOMAIN", "fastploy.test");
        vi.stubEnv("FP_AGENT_GATEWAY_KEY", "control-plane-restore-gateway-key-1");
    });
    afterEach(async () => {
        await fake?.close();
        vi.unstubAllEnvs();
        vi.restoreAllMocks();
    });

    async function heartbeat(server: FakeServer, lease: Partial<AgentLeaseReport> = {}) {
        if (!(await db().serverEventCursor.findUnique({ where: { serverId: server.id } }))?.epoch) {
            expect((await server.report(server.journal.snapshot())).status).toBe(200);
        }
        const answer = await server.report(server.journal.heartbeat({ ...server.journal.lease, ...lease }));
        expect(answer.status).toBe(200);
        return answer.body as { lease: { revision: string | null; epochs: { workload: string; epoch: number }[] } };
    }

    async function deliver(servers: FakeServer[]) {
        for (const server of servers) await agentWorkService.deliver(server.id);
    }

    const latestWorkloads = (server: FakeServer) =>
        workloadsDesiredZodModel.parse(server.latest("workloads.desired")?.payload ?? {});

    const held = async (computeId: string) =>
        (await db().compute.findUniqueOrThrow({ where: { id: computeId } })).restoreHeldSince;
    const owner = (workload: string) => db().workloadOwnership.findUnique({ where: { workload } });
    const sentKinds = (server: FakeServer) =>
        db()
            .agentWork.findMany({ where: { serverId: server.id }, select: { kind: true } })
            .then((items) => items.map(({ kind }) => kind));

    it("holds every Compute when the database runs on another cluster or timeline than it recorded", async () => {
        const { compute } = await createTestOrganizationAndCompute("held");
        expect(await controlPlaneRestoreService.detect()).toBe(false);
        expect(await controlPlaneRestoreService.detect()).toBe(false);
        expect(await held(compute.id)).toBeNull();
        const recorded = await db().controlPlaneDatabase.findUniqueOrThrow({ where: { id: 1 } });
        expect(recorded.systemIdentifier).toMatch(/^\d+$/);
        expect(recorded.timeline).toBeGreaterThanOrEqual(1);

        // A point-in-time recovery starts the next timeline of the same cluster.
        await db().controlPlaneDatabase.update({ where: { id: 1 }, data: { timeline: recorded.timeline - 1 } });
        vi.spyOn(console, "warn").mockImplementation(() => undefined);
        expect(await controlPlaneRestoreService.detect()).toBe(true);
        expect(await held(compute.id)).toBeInstanceOf(Date);
        expect(await controlPlaneRestoreService.held(compute.id)).toBe(true);
        expect(await db().controlPlaneDatabase.findUniqueOrThrow({ where: { id: 1 } })).toMatchObject({
            timeline: recorded.timeline,
        });
        // Recorded again: the next start is not a restore.
        expect(await controlPlaneRestoreService.detect()).toBe(false);
    });

    it("adopts every Agent's epochs and generation before it sends any document, and keeps a move made in the lost time", async () => {
        fake = await startFakeAgent({ servers: 2 });
        const [a, b] = fake.servers;
        if (!a || !b) throw new Error("two Servers");
        const { organizationId } = await db().compute.findUniqueOrThrow({ where: { id: fake.computeId } });
        const { project, environment } = await createTestProjectAndEnvironment("jobs", organizationId, fake.computeId);
        const app = await db().app.create({
            data: { name: "web", projectId: project.id, environmentId: environment.id },
        });
        const job = { appId: app.id, schedule: "0 3 * * *", command: "true" };
        await db().appCronJob.createMany({
            data: ["nightly", "hourly"].map((name) => ({ ...job, id: name, name })),
        });
        const workload = "cron:nightly";
        // As of the restored backup: A owns the job at epoch 1, and both Servers ran documents of the control plane.
        await db().workloadOwnership.create({ data: { workload, serverId: a.id, epoch: 1 } });
        await db().workloadOwnership.create({ data: { workload: "cron:hourly", serverId: b.id, epoch: 1 } });
        await heartbeat(a, { epochs: [{ workload, epoch: 1, held: true }] });
        await heartbeat(b);
        await deliver([a, b]);
        const before = latestWorkloads(b);
        expect(latestWorkloads(a)).toMatchObject({ ownership: [{ workload, epoch: 1 }] });

        // The control plane comes back from that backup, an hour behind: in the lost hour the job moved to B at epoch
        // 2, and B applied documents up to generation before + 5.
        await db().controlPlaneDatabase.upsert({
            where: { id: 1 },
            create: { id: 1, systemIdentifier: "0", timeline: 1 },
            update: { systemIdentifier: "0" },
        });
        vi.spyOn(console, "warn").mockImplementation(() => undefined);
        vi.spyOn(console, "log").mockImplementation(() => undefined);
        expect(await controlPlaneRestoreService.detect()).toBe(true);
        await db().agentWork.deleteMany({});

        // Held: renewals name nothing, no document goes out, no job moves, a lost Server's jobs stay put.
        const lostGeneration = before.generation + 5;
        expect((await heartbeat(a, { epochs: [{ workload, epoch: 2, held: false }] })).lease).toEqual({
            revision: null,
            epochs: [],
        });
        await deliver([a, b]);
        expect([...(await sentKinds(a)), ...(await sentKinds(b))]).not.toEqual(
            expect.arrayContaining([expect.stringMatching(/^(workloads\.desired|net\.config)$/)]),
        );
        // Placement would otherwise drop the job, whose App was never deployed.
        await cronJobPlacementService.reconcileAll();
        expect(await owner(workload)).toMatchObject({ serverId: a.id, epoch: 1 });
        expect(
            await cronJobPlacementService.takeOverFromLost(a.id, {
                signals: LOST,
                disturbed: false,
                observingSince: new Date(0),
            }),
        ).toEqual({
            decision: "wait",
            reason: "RESTORED",
        });
        expect(await controlPlaneReleaseService.releaseAdopted()).toEqual([]);

        // B reports what it holds: the job at epoch 2, and the generation it applied.
        await heartbeat(b, { epochs: [{ workload, epoch: 2, held: true }], generation: lostGeneration });
        expect(await owner(workload)).toMatchObject({ serverId: b.id, epoch: 2, movedFrom: a.id });
        expect(await controlPlaneReleaseService.releaseAdopted()).toEqual([fake.computeId]);
        expect(await held(fake.computeId)).toBeNull();

        // The first documents after the hold keep the move, at a generation B takes; A is told the job moved.
        await deliver([a, b]);
        const after = latestWorkloads(b);
        expect(after.generation).toBe(lostGeneration + 1);
        expect(after.ownership).toEqual([
            { workload: "cron:hourly", epoch: 1 },
            { workload, epoch: 2 },
        ]);
        expect(latestWorkloads(a)).toMatchObject({ ownership: [] });
        expect(netConfigZodModel.parse(a.latest("net.config")?.payload).moved).toEqual([
            { workload, from: a.id, epoch: 2 },
        ]);
        expect((await heartbeat(a, { epochs: [{ workload, epoch: 2, held: false }] })).lease.epochs).toEqual([]);
        expect(await owner(workload)).toMatchObject({ serverId: b.id, epoch: 2, movedFrom: null });
    });

    it("holds the Compute of an Agent that applied a later document than the control plane remembers", async () => {
        fake = await startFakeAgent({ servers: 2 });
        const [a, b] = fake.servers;
        if (!a || !b) throw new Error("two Servers");
        await heartbeat(a);
        expect(await held(fake.computeId)).toBeNull();

        vi.spyOn(console, "warn").mockImplementation(() => undefined);
        await heartbeat(a, { generation: 40 });
        const since = await held(fake.computeId);
        expect(since).toBeInstanceOf(Date);
        expect(await db().computeNode.findUniqueOrThrow({ where: { id: a.id } })).toMatchObject({
            workloadsGeneration: 40,
            workloadsContent: null,
        });
        // A's own renewal came before the hold, so both Servers must report again.
        expect(await controlPlaneReleaseService.releaseAdopted()).toEqual([]);
        await heartbeat(a, { generation: 40 });
        expect(await held(fake.computeId)).toEqual(since);
        await heartbeat(b);
        vi.spyOn(console, "log").mockImplementation(() => undefined);
        expect(await controlPlaneReleaseService.releaseAdopted()).toEqual([fake.computeId]);
        expect((await workloadDesiredService.desiredFor(a.id)).document().generation).toBe(41);
    });

    it("waits for a Server to list its Volumes' images again, which may say one moved", async () => {
        fake = await startFakeAgent({ servers: 1 });
        const [a] = fake.servers;
        if (!a) throw new Error("a Server");
        await db().computeNode.update({
            where: { id: a.id },
            data: { storageReportedAt: new Date(Date.now() - 60_000) },
        });
        await db().compute.update({ where: { id: fake.computeId }, data: { restoreHeldSince: new Date() } });
        await heartbeat(a);
        vi.spyOn(console, "warn").mockImplementation(() => undefined);
        vi.spyOn(console, "log").mockImplementation(() => undefined);
        expect(await controlPlaneReleaseService.releaseAdopted()).toEqual([]);

        await db().computeNode.update({ where: { id: a.id }, data: { storageReportedAt: new Date() } });
        expect(await controlPlaneReleaseService.releaseAdopted()).toEqual([fake.computeId]);
    });

    it("waits for a Server that does not report until it is removed from the Compute", async () => {
        fake = await startFakeAgent({ servers: 2 });
        const [a, b] = fake.servers;
        if (!a || !b) throw new Error("two Servers");
        await db().compute.update({ where: { id: fake.computeId }, data: { restoreHeldSince: new Date() } });
        await heartbeat(a);
        const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
        expect(await controlPlaneReleaseService.releaseAdopted()).toEqual([]);
        expect(await controlPlaneReleaseService.releaseAdopted()).toEqual([]);
        // Said once, not on every pass.
        expect(warn).toHaveBeenCalledTimes(1);
        expect(warn.mock.calls[0]?.[0]).toContain("fake-server-2");

        await db().computeNode.update({ where: { id: b.id }, data: { status: "DECOMMISSIONING" } });
        vi.spyOn(console, "log").mockImplementation(() => undefined);
        expect(await controlPlaneReleaseService.releaseAdopted()).toEqual([fake.computeId]);
    });
});

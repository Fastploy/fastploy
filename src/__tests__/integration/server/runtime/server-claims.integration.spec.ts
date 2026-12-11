import { randomUUID } from "node:crypto";
import { type FakeServer, startFakeAgent } from "@/__tests__/fake-agent.utils";
import { createPrismaTestContext, createTestProjectAndEnvironment } from "@/__tests__/prisma-test.utils";
import { failedKernels, recordFailedKernel } from "@/server/compute/failed-kernel.utils";
import taskService from "@/server/runtime/task.service";
import volumeRelocationService from "@/server/runtime/volume-relocation.service";
import workloadDesiredService from "@/server/runtime/workload-desired.service";
import type { AgentCronRun, AgentLeaseReport } from "@/shared/agent-protocol/v1/runtime";

const HIGHEST_INTEGER = 2 ** 31 - 1;

/**
 * Two organizations, each with a Compute of fake Agents, against PostgreSQL and the real handlers: what a Server
 * reports counts for its own Compute only, and a report no Agent would send holds up no other organization.
 */
describe("what a Server may report", () => {
    const ctx = createPrismaTestContext("server-claims");
    const db = () => ctx.getDataAccess().client;
    const started: Awaited<ReturnType<typeof startFakeAgent>>[] = [];

    beforeEach(() => {
        vi.stubEnv("BETTER_AUTH_SECRET", "server-claims-integration-secret");
        vi.stubEnv("FP_PLATFORM_DOMAIN", "fastploy.test");
        vi.stubEnv("FP_AGENT_GATEWAY_KEY", "server-claims-integration-gateway-key-1");
    });
    afterEach(async () => {
        await Promise.all(started.splice(0).map((fake) => fake.close()));
        vi.unstubAllEnvs();
        vi.restoreAllMocks();
    });

    /** A Compute of its own organization, with a streaming database and its Cron job on the first Server. */
    async function organization(name: string, count = 1) {
        const fake = await startFakeAgent({ servers: count });
        started.push(fake);
        const [server, second] = fake.servers;
        if (!server) throw new Error("a Server");
        const { computeId } = fake;
        const { organizationId } = await db().compute.findUniqueOrThrow({ where: { id: computeId } });
        const { project, environment } = await createTestProjectAndEnvironment(name, organizationId, computeId);
        const app = await db().app.create({
            data: { name, appType: "POSTGRES", projectId: project.id, environmentId: environment.id },
        });
        const storage = await db().objectStorageConnection.create({
            data: {
                name,
                organizationId,
                bucketName: "test",
                endpoint: "https://storage.example.test",
                region: "test",
                encryptedAccessKeyId: "test",
                encryptedSecretKey: "test",
            },
        });
        await db().backupPolicy.create({
            data: {
                organizationId,
                computeId,
                environmentId: environment.id,
                appId: app.id,
                storageConnectionId: storage.id,
                name,
                kind: "POSTGRES_PHYSICAL",
                schedule: "0 3 * * *",
                encryptedRecoveryKey: "test",
            },
        });
        const volume = await db().appVolume.create({
            data: {
                appId: app.id,
                containerMountPath: "/var/lib/fp-postgres",
                size: 1000,
                serverId: server.id,
                state: "READY",
            },
        });
        const job = await db().appCronJob.create({
            data: { appId: app.id, name: "nightly", schedule: "0 3 * * *", command: "true" },
        });
        await server.report(server.journal.snapshot());
        return {
            computeId,
            server,
            second,
            appId: app.id,
            environmentId: environment.id,
            jobId: job.id,
            cron: `cron:${job.id}`,
            database: `postgres:${app.id}`,
            volume: `volume:${volume.handle}`,
        };
    }

    async function heartbeat(server: FakeServer, lease: Partial<AgentLeaseReport> = {}, cronRuns: AgentCronRun[] = []) {
        const beat = server.journal.heartbeat({ ...server.journal.lease, ...lease });
        expect((await server.report({ ...beat, cronRuns })).status).toBe(200);
    }

    const owner = (workload: string) => db().workloadOwnership.findUnique({ where: { workload } });
    const epochsOf = async (server: FakeServer) =>
        (await db().serverLease.findUniqueOrThrow({ where: { serverId: server.id } })).epochs;

    it("takes the epochs of its own Compute's workloads only", async () => {
        const own = await organization("own");
        const other = await organization("other");
        const held = (workload: string) => ({ workload, epoch: 5, held: true });
        const owned = [own.cron, own.database, own.volume].map(held);

        await heartbeat(own.server, { epochs: [...[other.cron, other.database, other.volume].map(held), ...owned] });

        expect(await epochsOf(own.server)).toEqual(owned);
        expect(await owner(own.cron)).toMatchObject({ serverId: own.server.id, epoch: 5 });
        expect(await owner(own.database)).toMatchObject({ serverId: own.server.id, epoch: 5 });
        expect(await owner(other.cron)).toBeNull();

        await volumeRelocationService.reconcileOwnership();
        expect(await owner(other.database)).toMatchObject({ serverId: other.server.id, epoch: 1, movedFrom: null });
    });

    it("ignores an epoch or a generation no Compute reaches, so its workloads can still move", async () => {
        const own = await organization("own");
        const other = await organization("other");
        const beyond = [2 ** 30 + 1, HIGHEST_INTEGER, HIGHEST_INTEGER + 1, Number.MAX_SAFE_INTEGER];
        for (const number of beyond) {
            const epochs = [own.cron, own.database].map((workload) => ({ workload, epoch: number, held: true }));
            await heartbeat(own.server, { epochs, generation: number });
        }
        expect(await owner(own.cron)).toBeNull();

        await volumeRelocationService.reconcileOwnership();
        expect(await owner(own.database)).toMatchObject({ serverId: own.server.id, epoch: 1 });
        expect(await owner(other.database)).toMatchObject({ serverId: other.server.id, epoch: 1 });
        const { document } = await workloadDesiredService.desiredFor(own.server.id);
        expect(document.ownership).toEqual([{ workload: own.database, epoch: 1 }]);
        expect(await db().compute.findUnique({ where: { id: own.computeId } })).toMatchObject({
            restoreHeldSince: null,
        });

        // The highest one taken leaves the database all its later moves.
        await heartbeat(own.server, { epochs: [{ workload: own.database, epoch: 2 ** 30, held: false }] });
        await db().workloadOwnership.delete({ where: { workload: own.database } });
        await volumeRelocationService.reconcileOwnership();
        expect(await owner(own.database)).toMatchObject({ epoch: 2 ** 30 + 1 });
    });

    it("settles each Compute's database owners apart, so one that fails holds up no other", async () => {
        const failing = await organization("failing", 2);
        const other = await organization("other");
        const second = failing.second?.id ?? "";
        await db().workloadOwnership.create({
            data: { workload: failing.database, serverId: second, epoch: HIGHEST_INTEGER },
        });
        const logged = vi.spyOn(console, "error").mockImplementation(() => undefined);

        await volumeRelocationService.reconcileOwnership();

        expect(await owner(other.database)).toMatchObject({ serverId: other.server.id, epoch: 1 });
        expect(await owner(failing.database)).toMatchObject({ serverId: second, epoch: HIGHEST_INTEGER });
        expect(logged).toHaveBeenCalledWith(
            expect.stringContaining("database owners were not settled"),
            expect.objectContaining({ computeId: failing.computeId }),
        );
    });

    const run = (of: { jobId: string; appId: string }, changes: Partial<AgentCronRun> = {}): AgentCronRun => ({
        id: randomUUID(),
        job: of.jobId,
        app: of.appId,
        epoch: 1,
        command: "true",
        dueAt: "2026-12-04T03:00:00Z",
        state: "FAILED",
        skipped: 0,
        startedAt: "2026-12-04T03:00:00Z",
        finishedAt: "2026-12-04T03:00:05Z",
        timeoutSeconds: 60,
        exitCode: 1,
        oomKilled: false,
        timedOut: false,
        fenced: false,
        lost: false,
        error: "The command exited with code 1.",
        ...changes,
    });

    it("records Cron job runs of its own Compute's Apps only", async () => {
        const own = await organization("own");
        const other = await organization("other");
        const mine = run(own);

        await heartbeat(own.server, {}, [
            run(other),
            run({ jobId: other.jobId, appId: own.appId }, { dueAt: "2026-12-04T04:00:00Z" }),
            mine,
        ]);

        expect(await db().appJobRun.count({ where: { appId: other.appId } })).toBe(0);
        const recorded = await db().appJobRun.findMany({ where: { appId: own.appId }, orderBy: { dueAt: "asc" } });
        expect(recorded).toMatchObject([
            { id: mine.id, cronJobId: own.jobId, serverId: own.server.id },
            { cronJobId: null, cronJobName: null },
        ]);
    });

    it("updates only a run its Server started", async () => {
        const own = await organization("own", 2);
        const other = await organization("other");
        const elsewhere = run(other, { state: "RUNNING", finishedAt: null, exitCode: null, error: null });
        const beside = run(own, { state: "RUNNING", finishedAt: null, exitCode: null, error: null });
        await heartbeat(other.server, {}, [elsewhere]);
        await heartbeat(own.server, {}, [beside]);
        if (!own.second) throw new Error("two Servers");
        await own.second.report(own.second.journal.snapshot());

        const ended = { state: "FAILED", finishedAt: "2026-12-04T03:00:05Z", exitCode: 1 } as const;
        await heartbeat(own.second, {}, [
            run(own, { ...ended, id: elsewhere.id }),
            run(own, { ...ended, id: beside.id }),
        ]);

        for (const { id, appId, serverId } of [
            { id: elsewhere.id, appId: other.appId, serverId: other.server.id },
            { id: beside.id, appId: own.appId, serverId: own.server.id },
        ])
            expect(await db().appJobRun.findUnique({ where: { id } })).toMatchObject({
                appId,
                serverId,
                status: "RUNNING",
            });

        await heartbeat(own.server, {}, [{ ...beside, ...ended }]);
        expect(await db().appJobRun.findUnique({ where: { id: beside.id } })).toMatchObject({ status: "FAILED" });
    });

    it("takes no time whose year the database's driver can't read back", async () => {
        const own = await organization("own");
        // Later than any four-digit year in UTC.
        const late = "9999-12-31T23:59:59-14:00";
        const beat = own.server.journal.heartbeat();

        expect((await own.server.report({ ...beat, cronRuns: [run(own, { finishedAt: late })] })).status).toBe(400);

        expect(await db().appJobRun.count()).toBe(0);
    });

    it("keeps what a Server reports without the NUL characters PostgreSQL's text can't hold", async () => {
        const own = await organization("own");
        const reported = run(own, { command: "echo\0 hi" });
        await heartbeat(own.server, {}, [reported]);
        expect(await db().appJobRun.findUnique({ where: { id: reported.id } })).toMatchObject({ command: "echo hi" });
    });

    it("keeps a kernel that failed on a Compute off its own Servers, and one a migration names off every Server", async () => {
        const own = await organization("own");
        const other = await organization("other");
        vi.spyOn(console, "warn").mockImplementation(() => undefined);
        // As a migration writes it.
        await db().failedKernel.create({ data: { release: "7.0.0-42-generic", reason: "It can't mount a Volume." } });

        for (const reason of ["It failed the check.", "It failed again."])
            await recordFailedKernel(own.computeId, "7.0.0-99-generic", reason);

        expect(await failedKernels(own.computeId)).toContain("7.0.0-99-generic");
        expect(await failedKernels(other.computeId)).not.toContain("7.0.0-99-generic");
        for (const { computeId } of [own, other]) expect(await failedKernels(computeId)).toContain("7.0.0-42-generic");
    });

    it("gives a task no address outside its Server's container subnet", async () => {
        const own = await organization("own", 2);
        const second = own.second?.id ?? "";
        const { containerSubnet } = await db().computeNode.findUniqueOrThrow({ where: { id: second } });
        expect(containerSubnet).toBe("10.42.2.0/23");
        const task = (address: string) =>
            db()
                .task.create({
                    data: {
                        id: `t${randomUUID().replaceAll("-", "").slice(0, 12)}`,
                        serverId: second,
                        appId: own.appId,
                        environmentId: own.environmentId,
                        source: `test:${address}`,
                        payload: {},
                        timeoutSeconds: 60,
                    },
                })
                .then(async ({ id }) => {
                    const flags = { oomKilled: false, timedOut: false, cancelled: false, fenced: false };
                    await taskService.recordStarted(id, { address, exitCode: null, ...flags });
                    return db().task.findUniqueOrThrow({ where: { id } });
                });

        expect(await task("10.42.0.9")).toMatchObject({ state: "RUNNING", address: null });
        expect(await task("10.42.3.9")).toMatchObject({ state: "RUNNING", address: "10.42.3.9" });
    });
});

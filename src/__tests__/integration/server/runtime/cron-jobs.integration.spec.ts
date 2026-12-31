vi.mock("undici", async (original) =>
    (await import("@/__tests__/fake-registry.utils")).withFakeRegistry(await original()),
);
// The spec drives the worker's passes itself, one at a time.
vi.mock("@/server/signals/rollout.signal", () => ({ rolloutSignal: { publish: vi.fn(async () => undefined) } }));
vi.mock("@/server/deployments/deployment-logs.service", () => ({
    default: {
        setOwnerAppId: vi.fn(),
        catchErrosAndLog: vi.fn(async (_id: string, operation: () => Promise<unknown>) => operation()),
    },
    dlog: vi.fn(),
}));

import { randomUUID } from "node:crypto";
import type { Server } from "node:http";
import { performance } from "node:perf_hooks";
import { type FakeServer, startFakeAgent } from "@/__tests__/fake-agent.utils";
import { type FakeImage, setFakeRegistry, startFakeRegistry } from "@/__tests__/fake-registry.utils";
import { createPrismaTestContext, createTestProjectAndEnvironment } from "@/__tests__/prisma-test.utils";
import appService from "@/server/apps/app.service";
import agentWorkService from "@/server/compute/agent-work.service";
import computeDecommissionService from "@/server/compute/compute-decommission.service";
import deploymentService from "@/server/deployments/deployment.service";
import deploymentCancelService from "@/server/deployments/deployment-cancel.service";
import appJobService from "@/server/jobs/app-job.service";
import appJobRunService from "@/server/jobs/app-job-run.service";
import cronJobPlacementService from "@/server/runtime/cron-job-placement.service";
import drainService from "@/server/runtime/drain.service";
import netConfigService from "@/server/runtime/net-config.service";
import rolloutService from "@/server/runtime/rollout.service";
import serverLeaseService from "@/server/runtime/server-lease.service";
import { MOVE_WAIT_MS, VOUCHED_AFTER_MS } from "@/server/runtime/server-loss.utils";
import { closeListenConnection } from "@/server/signals/notify";
import { netConfigZodModel } from "@/shared/agent-protocol/v1/net";
import {
    type AgentContainerStatus,
    type AgentCronRun,
    taskRunZodModel,
    workloadsDesiredZodModel,
} from "@/shared/agent-protocol/v1/runtime";
import { required } from "@/shared/utils/required.utils";
import { ServerHealthService } from "@/worker/jobs/server-health.service";

const image = (revision: number): FakeImage => ({ ports: ["3000/tcp"], revision });
const registry = (revision: number) => ({
    hosts: { "ghcr.io": { repositories: { "acme/web": { private: false, tags: { latest: image(revision) } } } } },
});

const MINUTE_AGO = () => new Date(Date.now() - 60_000).toISOString();
const LOST = { noSession: true, noHandshake: true, outsideProbeFails: true };

/**
 * Cron jobs on the Agent against PostgreSQL and the FakeAgent: each job is owned by one Apps Server, whose
 * `workloads.desired` carries it with its App's current Deployment; a move is fenced by revision and raises the epoch;
 * a lost Server's jobs move only by the lease rule; the runs a heartbeat carries are recorded once.
 */
// Each test drives the worker, the reconciler and the fake Agents through whole deploys, round by round: a few seconds
// alone, past Vitest's 20 on a busy CI machine, so each has a minute.
describe("Cron jobs on the runtime", { timeout: 60_000 }, () => {
    const ctx = createPrismaTestContext("cron-jobs");
    const db = () => ctx.getDataAccess().client;
    let registryServer: Server;
    let fake: Awaited<ReturnType<typeof startFakeAgent>> | undefined;

    beforeAll(async () => {
        registryServer = await startFakeRegistry(registry(1));
    });
    afterAll(async () => {
        registryServer.close();
        await closeListenConnection();
    });
    beforeEach(() => {
        vi.clearAllMocks();
        setFakeRegistry(registry(1));
        vi.stubEnv("BETTER_AUTH_SECRET", "cron-jobs-integration-secret");
        vi.stubEnv("FP_PLATFORM_DOMAIN", "fastploy.test");
        vi.stubEnv("FP_AGENT_GATEWAY_KEY", "cron-jobs-integration-gateway-key-1");
    });
    afterEach(async () => {
        await fake?.close();
        vi.unstubAllEnvs();
        vi.restoreAllMocks();
    });

    /** Two Servers, a web App deployed on them, and a Cron job of it. */
    async function seed() {
        fake = await startFakeAgent({ servers: 2 });
        await db().computeNode.updateMany({
            where: { computeId: fake.computeId },
            data: { cpuMillis: 4000, memoryBytes: BigInt(8 * 1024 ** 3) },
        });
        const compute = await db().compute.findUniqueOrThrow({ where: { id: fake.computeId } });
        const { project, environment } = await createTestProjectAndEnvironment(
            "Cron",
            compute.organizationId,
            compute.id,
        );
        const app = await appService.save({
            name: "web",
            projectId: project.id,
            environmentId: environment.id,
            sourceType: "CONTAINER",
            containerImageSource: "ghcr.io/acme/web:latest",
            replicas: 1,
        });
        await appService.buildAndDeploy(app.id);
        await settle(app.id);
        const job = await appJobService.save(app.id, {
            name: "nightly",
            schedule: "*/5 * * * *",
            command: "node report.js",
            enabled: true,
            timeoutMinutes: 10,
        });
        return { appId: app.id, jobId: job.id, workload: `cron:${job.id}`, servers: fake.servers };
    }

    /** Each Agent takes its pending items, applies its document and runs its Replicas healthy. */
    async function agentsApply(servers: FakeServer[]) {
        for (const server of servers) {
            await agentWorkService.deliver(server.id);
            const document = server.latest("workloads.desired");
            if (!document) continue;
            const { replicas } = workloadsDesiredZodModel.parse(document.payload);
            server.journal.revision = document.revision;
            const changes: { replica: string; container: AgentContainerStatus | null }[] = replicas.map((replica) => ({
                replica: replica.id,
                container: container(replica),
            }));
            for (const id of server.journal.containers.keys())
                if (!replicas.some((replica) => replica.id === id)) changes.push({ replica: id, container: null });
            const sent = await server.report(server.journal.events(changes));
            if (sent.status === 409) await server.report(server.journal.snapshot());
            await server.report(server.journal.heartbeat());
        }
    }

    function container(replica: { id: string; app: string; environment: string; state: string }) {
        const base: AgentContainerStatus = {
            id: replica.id,
            app: replica.app,
            environment: replica.environment,
            phase: "STOPPED",
            ready: false,
            restarts: 0,
            crashes: 0,
            startedAt: null,
            readySince: null,
            lastExit: null,
            message: null,
            ports: [3000],
            address: null,
        };
        if (replica.state === "STOP") return base;
        return { ...base, phase: "RUNNING" as const, ready: true, startedAt: MINUTE_AGO(), readySince: MINUTE_AGO() };
    }

    async function settle(appId: string) {
        for (let round = 0; round < 40; round++) {
            for (const deploymentId of await rolloutService.follow(appId))
                await deploymentCancelService.rollBackStopped(appId, deploymentId);
            await agentsApply(fake?.servers ?? []);
            await db().replica.updateMany({
                where: { desiredState: "DRAIN" },
                data: { drainingAt: new Date(Date.now() - 60_000) },
            });
            if ((await db().rollout.count({ where: { appId, endedAt: null } })) === 0) return;
        }
        throw new Error("The rollout did not end within 40 rounds.");
    }

    /** The Cron jobs a Server's latest document carries, after delivering its work. */
    async function cronJobsOf(server: FakeServer) {
        await agentWorkService.deliver(server.id);
        const document = server.latest("workloads.desired");
        return document ? workloadsDesiredZodModel.parse(document.payload) : undefined;
    }

    const owner = (workload: string) => db().workloadOwnership.findUniqueOrThrow({ where: { workload } });
    const byId = (servers: FakeServer[], id: string) => {
        const server = servers.find((each) => each.id === id);
        if (!server) throw new Error(`No Server ${id}`);
        return server;
    };

    const cronRun = (patch: Partial<AgentCronRun> & Pick<AgentCronRun, "job" | "app">): AgentCronRun => ({
        id: randomUUID(),
        epoch: 1,
        command: "node report.js",
        dueAt: "2026-12-08T03:00:00.000Z",
        state: "RUNNING",
        skipped: 0,
        startedAt: "2026-12-08T03:00:01.000Z",
        finishedAt: null,
        timeoutSeconds: 600,
        exitCode: null,
        oomKilled: false,
        timedOut: false,
        fenced: false,
        lost: false,
        error: null,
        ...patch,
    });

    it("puts the job in one Server's document with its App's current Deployment, and Run now goes there", async () => {
        const { appId, jobId, workload, servers } = await seed();
        const owned = await owner(workload);
        expect(owned).toMatchObject({ epoch: 1, movingTo: null, movedFrom: null });
        const ownerServer = byId(servers, owned.serverId);
        const other = servers.find(({ id }) => id !== owned.serverId) as FakeServer;

        const document = await cronJobsOf(ownerServer);
        expect(document?.ownership).toContainEqual({ workload, epoch: 1 });
        expect(document?.cronJobs).toEqual([
            expect.objectContaining({
                id: jobId,
                app: appId,
                schedule: "*/5 * * * *",
                command: "node report.js",
                timeoutSeconds: 600,
                since: owned.since.toISOString(),
                spec: expect.objectContaining({ command: ["sh", "-c", "node report.js"], volumes: [] }),
            }),
        ]);
        const firstImage = document?.cronJobs[0]?.spec.image;
        expect((await cronJobsOf(other))?.cronJobs ?? []).toEqual([]);

        // Run now is a task on the job's Server, named by the job.
        await appJobService.runNow(appId, jobId);
        await agentWorkService.deliver(ownerServer.id);
        await agentWorkService.deliver(other.id);
        expect(other.operations("task.run")).toEqual([]);
        const [item] = ownerServer.operations("task.run");
        expect(taskRunZodModel.parse(item?.payload).cronJob).toBe(jobId);

        // A new Deployment's image is what the next run uses.
        setFakeRegistry(registry(2));
        await appService.buildAndDeploy(appId);
        await settle(appId);
        await cronJobPlacementService.reconcile(fake?.computeId ?? "");
        const next = (await cronJobsOf(ownerServer))?.cronJobs[0]?.spec.image;
        expect(next).toMatch(/@sha256:/);
        expect(next).not.toBe(firstImage);
    });

    it("places the jobs of a Compute with one, forgets those of a Server that still owns one, and skips the others", async () => {
        const { appId, jobId, workload, servers } = await seed();
        const { computeId } = required(fake);
        const compute = await db().compute.findUniqueOrThrow({ where: { id: computeId } });
        await db().compute.create({
            data: { organizationId: compute.organizationId, name: "No Cron job", status: "READY" },
        });
        const reconcile = vi.spyOn(cronJobPlacementService, "reconcile");
        const placedBy = async () => {
            reconcile.mockClear();
            const { queries } = await ctx.recordQueries(() => cronJobPlacementService.reconcileAll());
            return { computes: reconcile.mock.calls.flat(), statements: queries.length };
        };

        await db().workloadOwnership.delete({ where: { workload } });
        expect((await placedBy()).computes).toEqual([computeId]);
        expect(servers.map(({ id }) => id)).toContain((await owner(workload)).serverId);

        // Its App is being deleted: the job is placed nowhere, and its Server still owns it until the next pass.
        await db().app.update({ where: { id: appId }, data: { deletionStatus: "DELETING" } });
        expect((await placedBy()).computes).toEqual([computeId]);
        expect(await db().workloadOwnership.findUnique({ where: { workload } })).toBeNull();
        expect(await placedBy()).toEqual({ computes: [], statements: 1 });
        expect(await db().appCronJob.count({ where: { id: jobId } })).toBe(1);
    });

    it("moves a job off a drained Server only once that Server applied a document without it, at a raised epoch", async () => {
        const { workload, servers } = await seed();
        const reconcile = () => cronJobPlacementService.reconcile(required(fake).computeId);
        const from = (await owner(workload)).serverId;
        const to = required(servers.find(({ id }) => id !== from)).id;
        expect(required(await cronJobsOf(byId(servers, from))).cronJobs).toHaveLength(1);
        await db().computeNode.update({ where: { id: from }, data: { schedulable: false } });

        // The old Server's Agent has not applied its new document yet: the job is in neither.
        byId(servers, from).reachable = false;
        await reconcile();
        expect(await owner(workload)).toMatchObject({ serverId: from, movingTo: to, epoch: 1 });
        expect((await cronJobsOf(byId(servers, to)))?.cronJobs ?? []).toEqual([]);
        await reconcile();
        expect(await owner(workload)).toMatchObject({ serverId: from, movingTo: to });

        // It applies a document without the job: the job joins the new Server, moved from the old one.
        byId(servers, from).reachable = true;
        const left = required(await cronJobsOf(byId(servers, from)));
        expect(left.cronJobs).toEqual([]);
        expect(left.ownership).not.toContainEqual(expect.objectContaining({ workload }));
        await reconcile();
        const moved = await owner(workload);
        expect(moved).toMatchObject({ serverId: to, movingTo: null, movedFrom: from, epoch: 2 });
        const joined = required(await cronJobsOf(byId(servers, to)));
        expect(joined.ownership).toContainEqual({ workload, epoch: 2 });
        expect(joined.cronJobs.map(({ since }) => since)).toEqual([moved.since.toISOString()]);
    });

    it("removes a Server only once its Cron job left it, so the job's ownership never goes with the Server's row", async () => {
        const { appId, workload, servers } = await seed();
        for (const server of servers) await agentWorkService.deliver(server.id);
        const from = (await owner(workload)).serverId;
        // A stopped App has no Replica to move, and its job is still owned: only the job holds the removal.
        await deploymentService.stopApp(await appService.getExtendedById(appId));
        await db().computeNode.update({ where: { id: from }, data: { status: "DECOMMISSIONING" } });

        // The Server has not applied a document without the job: the removal's drain waits.
        byId(servers, from).reachable = false;
        const computeId = fake?.computeId ?? "";
        await drainService.start(computeId, from);
        const pass = () => drainService.progress(computeId, from, { moveVolumes: true });
        await vi.waitFor(
            async () => {
                expect(await pass()).toEqual({ done: false, waiting: "Moving 1 Cron job to another Server." });
                expect((await owner(workload)).movingTo).not.toBeNull();
            },
            { timeout: 10_000 },
        );
        expect(await owner(workload)).toMatchObject({ serverId: from, epoch: 1 });

        // Once it applied one, the job moves and the drain is done.
        byId(servers, from).reachable = true;
        await vi.waitFor(
            async () => {
                for (const server of servers) await agentWorkService.deliver(server.id);
                expect(await pass()).toEqual({ done: true });
            },
            { timeout: 15_000, interval: 250 },
        );
        expect(await owner(workload)).toMatchObject({ movedFrom: from, epoch: 2, movingTo: null });
        expect((await owner(workload)).serverId).not.toBe(from);
    });

    it("moves a lost Server's jobs only by the lease rule, from its last renewal, at a raised epoch", async () => {
        const { workload, servers } = await seed();
        const lost = (await owner(workload)).serverId;
        const member = servers.find(({ id }) => id !== lost) as FakeServer;
        for (const server of servers) {
            await agentWorkService.deliver(server.id);
            await server.report(server.journal.snapshot());
            await server.report(server.journal.heartbeat());
        }
        const clock = async () =>
            (await db().$queryRaw<{ now: Date }[]>`SELECT clock_timestamp() AS "now"`)[0]?.now ?? new Date(0);
        const t0 = new Date((await clock()).getTime() - MOVE_WAIT_MS.cron - 20_000);
        await db().serverLease.update({ where: { serverId: lost }, data: { renewedAt: t0 } });
        await member.report(
            member.journal.heartbeat({
                watchingMs: 3_600_000,
                contacts: [{ server: lost, ageMs: MOVE_WAIT_MS.cron + 60_000 }],
                epochs: [],
                generation: 0,
            }),
        );
        const context = {
            signals: LOST,
            disturbed: false,
            observingSince: new Date((await clock()).getTime() - 3_600_000),
        };

        const monotonic = vi.spyOn(performance, "now").mockReturnValue(0);
        expect(await cronJobPlacementService.takeOverFromLost(lost, context)).toMatchObject({ decision: "wait" });
        expect(await owner(workload)).toMatchObject({ serverId: lost, epoch: 1 });

        monotonic.mockReturnValue(MOVE_WAIT_MS.cron);
        expect(await cronJobPlacementService.takeOverFromLost(lost, context)).toEqual({ decision: "move", since: t0 });
        const moved = await owner(workload);
        expect(moved).toMatchObject({ serverId: member.id, movedFrom: lost, epoch: 2, since: t0 });
        expect((await cronJobsOf(member))?.cronJobs.map(({ since }) => since)).toEqual([t0.toISOString()]);
    });

    /** A two-Server Compute whose job's owner renewed last 200 s ago, and the worker observing for an hour. */
    async function lostOwner() {
        const { workload, servers } = await seed();
        const lost = (await owner(workload)).serverId;
        const member = servers.find(({ id }) => id !== lost) as FakeServer;
        for (const server of servers) {
            await agentWorkService.deliver(server.id);
            await server.report(server.journal.snapshot());
            await server.report(server.journal.heartbeat());
        }
        const clock = async () =>
            (await db().$queryRaw<{ now: Date }[]>`SELECT clock_timestamp() AS "now"`)[0]?.now ?? new Date(0);
        const t0 = new Date((await clock()).getTime() - MOVE_WAIT_MS.cron - 20_000);
        await db().serverLease.update({ where: { serverId: lost }, data: { renewedAt: t0 } });
        /** The member's renewal, its last contact with the lost Server `afterT0` ms after T0; answers that contact. */
        const contacted = async (afterT0: number) => {
            const ageMs = (await clock()).getTime() - (t0.getTime() + afterT0);
            await member.report(
                member.journal.heartbeat({
                    watchingMs: 3_600_000,
                    contacts: [{ server: lost, ageMs }],
                    epochs: [],
                    generation: 0,
                }),
            );
            const lease = await db().serverLease.findUniqueOrThrow({ where: { serverId: member.id } });
            const [contact] = lease.contacts as { at: string }[];
            return new Date(contact?.at ?? 0);
        };
        const context = {
            signals: LOST,
            disturbed: false,
            observingSince: new Date((await clock()).getTime() - 3_600_000),
        };
        // The worker first observes T0 with its monotonic clock at 0, then waits as long on it.
        const monotonic = vi.spyOn(performance, "now").mockReturnValue(0);
        const observed = async () => {
            expect(await cronJobPlacementService.takeOverFromLost(lost, context)).toMatchObject({ decision: "wait" });
            monotonic.mockReturnValue(MOVE_WAIT_MS.cron);
        };
        return { workload, lost, member, contacted, context, observed };
    }

    it("moves a job off a Server that probed its peer for seconds after T0, firing only due times after that", async () => {
        // The Server went off 8 s after its last renewal and its peer heard its probes until then. It may have fired a
        // due time on such a probe's answer, so the new owner starts after the last contact.
        const { workload, lost, member, contacted, context, observed } = await lostOwner();
        const contact = await contacted(8_000);
        await observed();
        expect(await cronJobPlacementService.takeOverFromLost(lost, context)).toEqual({
            decision: "move",
            since: contact,
        });
        expect(await owner(workload)).toMatchObject({ serverId: member.id, movedFrom: lost, epoch: 2, since: contact });
        expect((await cronJobsOf(member))?.cronJobs.map(({ since }) => since)).toEqual([contact.toISOString()]);
    });

    it("keeps a job on a Server its peer heard from at T0 + L - P - P/2 or later, which may still run it", async () => {
        const { workload, lost, contacted, context, observed } = await lostOwner();
        await contacted(VOUCHED_AFTER_MS);
        await observed();
        expect(await cronJobPlacementService.takeOverFromLost(lost, context)).toMatchObject({
            decision: "blocked",
            reason: "MEMBER_CONTACTED",
        });
        expect(await owner(workload)).toMatchObject({ serverId: lost, epoch: 1, movingTo: null });
    });

    it("moves nothing off a Server without a lease row, whose first renewal nothing would hold back", async () => {
        const { workload, lost, contacted, context, observed } = await lostOwner();
        // T0 is then when the worker started observing, an hour ago: the member's contact long before it.
        await contacted(-3_500_000);
        await db().serverLease.delete({ where: { serverId: lost } });
        await observed();
        expect(await serverLeaseService.verdict(lost, { ...context, kind: "cron" })).toMatchObject({
            decision: "move",
        });
        expect(await cronJobPlacementService.takeOverFromLost(lost, context)).toEqual({
            decision: "wait",
            reason: "NOT_LOST",
        });
        expect(await owner(workload)).toMatchObject({ serverId: lost, epoch: 1, movedFrom: null });
    });

    it("calls the move off when the lost Server renews after the verdict, so its renewal never names the job twice", async () => {
        const { workload, lost, contacted, context, observed } = await lostOwner();
        await contacted(-5_000);
        await observed();
        const verdict = serverLeaseService.verdict.bind(serverLeaseService);
        vi.spyOn(serverLeaseService, "verdict").mockImplementationOnce(async (...args) => {
            const decided = await verdict(...args);
            // The Server comes back between the verdict and the move.
            await db().serverLease.update({ where: { serverId: lost }, data: { renewedAt: new Date() } });
            return decided;
        });
        expect(await cronJobPlacementService.takeOverFromLost(lost, context)).toEqual({
            decision: "wait",
            reason: "NOT_LOST",
        });
        expect(await owner(workload)).toMatchObject({ serverId: lost, epoch: 1, movedFrom: null });
    });

    it("forgets a lost Server only once the failure detector moved its jobs by the lease rule, so none overlaps it", async () => {
        const { workload, servers } = await seed();
        const lost = (await owner(workload)).serverId;
        const member = servers.find(({ id }) => id !== lost) as FakeServer;
        for (const server of servers) {
            await agentWorkService.deliver(server.id);
            await server.report(server.journal.snapshot());
            await server.report(server.journal.heartbeat());
        }
        const clock = async () =>
            (await db().$queryRaw<{ now: Date }[]>`SELECT clock_timestamp() AS "now"`)[0]?.now ?? new Date(0);
        // The Server went quiet just after its last renewal, T0, and its removal failed as it never answered.
        const t0 = new Date((await clock()).getTime() - MOVE_WAIT_MS.cron - 20_000);
        await db().serverLease.update({ where: { serverId: lost }, data: { renewedAt: t0 } });
        await db().serverEventCursor.update({ where: { serverId: lost }, data: { heartbeatAt: t0 } });
        await db().agentSession.updateMany({ where: { serverId: lost }, data: { closedAt: t0 } });
        await db().agentSession.updateMany({ data: { connectedAt: new Date(t0.getTime() - 600_000) } });
        const removed = await db().computeNode.update({ where: { id: lost }, data: { status: "ERROR" } });
        await member.report(
            member.journal.heartbeat({
                watchingMs: 3_600_000,
                contacts: [{ server: lost, ageMs: MOVE_WAIT_MS.cron + 60_000 }],
                epochs: [],
                generation: 0,
            }),
        );
        const { organizationId } = await db().compute.findUniqueOrThrow({ where: { id: removed.computeId } });
        const forget = () =>
            computeDecommissionService.forgetNode(organizationId, removed.computeId, removed.name, removed.name);
        const health = new ServerHealthService(new Date((await clock()).getTime() - 3_600_000));

        // Forgetting it now would place its job at once, while it may still run it: refused.
        await expect(forget()).rejects.toThrow(`${removed.name} still owns a Cron job.`);
        // Lost, but the lease rule's wait has not passed on the worker's clock: the job stays.
        const monotonic = vi.spyOn(performance, "now").mockReturnValue(0);
        await health.tick();
        expect(await owner(workload)).toMatchObject({ serverId: lost, epoch: 1 });
        await expect(forget()).rejects.toThrow("still owns a Cron job");

        monotonic.mockReturnValue(MOVE_WAIT_MS.cron);
        await health.tick();
        expect(await owner(workload)).toMatchObject({ serverId: member.id, movedFrom: lost, epoch: 2, since: t0 });

        await forget();
        expect(await db().computeNode.findUnique({ where: { id: lost } })).toBeNull();
        // The job stays where the lease rule put it, waiting for no acknowledgement from the forgotten Server.
        expect(await owner(workload)).toMatchObject({ serverId: member.id, movedFrom: null, epoch: 2 });
    });

    it("records each run a heartbeat carries once, never back to running, and one run per due time", async () => {
        const { appId, jobId, workload, servers } = await seed();
        const server = byId(servers, (await owner(workload)).serverId);
        await server.report(server.journal.snapshot());
        const runs = (...cronRuns: AgentCronRun[]) => server.report(server.journal.heartbeat(undefined, cronRuns));

        const running = cronRun({ job: jobId, app: appId });
        expect((await runs(running)).status).toBe(200);
        expect(await appJobService.getRun(appId, running.id)).toMatchObject({
            status: "RUNNING",
            trigger: "SCHEDULE",
            cronJobId: jobId,
            job: "nightly",
        });
        const ended = {
            ...running,
            state: "FAILED" as const,
            exitCode: 2,
            finishedAt: "2026-12-08T03:00:09.000Z",
        };
        await runs(ended);
        await runs(ended);
        await runs(running);
        expect(await db().appJobRun.count({ where: { cronJobId: jobId } })).toBe(1);
        expect(await appJobService.getRun(appId, running.id)).toMatchObject({
            status: "FAILED",
            exitCode: 2,
            failure: "the command exited with code 2.",
        });

        // A skipped record of a due time that ran gives way; a run of a due time recorded as skipped replaces it.
        await runs(cronRun({ job: jobId, app: appId, state: "SKIPPED", startedAt: null, error: "late" }));
        expect(await db().appJobRun.count({ where: { cronJobId: jobId } })).toBe(1);
        const dueAt = "2026-12-08T03:05:00.000Z";
        const skipped = cronRun({ job: jobId, app: appId, dueAt, state: "SKIPPED", skipped: 2, startedAt: null });
        await runs(skipped);
        expect(await appJobService.getRun(appId, skipped.id)).toMatchObject({ status: "SKIPPED" });
        await runs(cronRun({ job: jobId, app: appId, dueAt, epoch: 2 }));
        expect(await db().appJobRun.findMany({ where: { cronJobId: jobId, dueAt: new Date(dueAt) } })).toEqual([
            expect.objectContaining({ status: "RUNNING" }),
        ]);

        // A run its Server lost ends as lost.
        const lost = cronRun({ job: jobId, app: appId, dueAt: "2026-12-08T03:10:00.000Z" });
        await runs({ ...lost, state: "FAILED", lost: true, finishedAt: "2026-12-08T03:11:00.000Z" });
        expect(await appJobService.getRun(appId, lost.id)).toMatchObject({
            status: "FAILED",
            failure:
                "its Server restarted or lost it before Fastploy saw how it ended. It may have done part of its work, so Fastploy does not run it again by itself.",
        });

        // Only a heartbeat carries runs.
        const events = await server.report({
            ...server.journal.events([]),
            cronRuns: [cronRun({ job: jobId, app: appId })],
        });
        expect(events.status).not.toBe(200);
    });

    it("lets a running run reach the other Servers' containers from its address, and no longer once it ended", async () => {
        const { appId, jobId, workload, servers } = await seed();
        const server = byId(servers, (await owner(workload)).serverId);
        const other = servers.find(({ id }) => id !== server.id) as FakeServer;
        await server.report(server.journal.snapshot());
        const runs = (...cronRuns: AgentCronRun[]) => server.report(server.journal.heartbeat(undefined, cronRuns));
        /** The run addresses the other Server's latest net.config admits as a task of the App. */
        const admitted = async () => {
            await agentWorkService.deliver(other.id);
            const document = other.latest("net.config");
            const { members } = netConfigZodModel.parse(document?.payload).isolation;
            return members.filter(({ role, app }) => role === "TASK" && app === appId).map(({ address }) => address);
        };
        const address = server.addressOf("cron-run");

        const published = vi.spyOn(netConfigService, "publishForServer");
        const running = cronRun({ job: jobId, app: appId });
        await runs(running);
        expect(await admitted()).toEqual([]);
        expect(published).not.toHaveBeenCalled();
        // The heartbeat that brings the address wakes the Servers whose document changed.
        await runs({ ...running, address });
        expect(published).toHaveBeenCalledWith(server.id);
        expect(await admitted()).toEqual([address]);
        // An address outside the Server's container subnet is not the Server's to give.
        const stray = cronRun({ job: jobId, app: appId, dueAt: "2026-12-08T03:05:00.000Z", address: "10.42.200.9" });
        await runs(stray);
        expect(await admitted()).toEqual([address]);

        published.mockClear();
        await runs({ ...running, address, state: "SUCCEEDED", exitCode: 0, finishedAt: "2026-12-08T03:00:09.000Z" });
        expect(published).toHaveBeenCalledWith(server.id);
        expect(await admitted()).toEqual([]);
        expect(await db().appJobRun.findUniqueOrThrow({ where: { id: running.id } })).toMatchObject({
            status: "SUCCEEDED",
            address: null,
        });

        // A run its Server never ended, lost with it, leaves the Traffic rules as it ends.
        const lost = cronRun({ job: jobId, app: appId, dueAt: "2026-12-08T03:10:00.000Z", address });
        await runs(lost);
        expect(await admitted()).toEqual([address]);
        const computePublished = vi.spyOn(netConfigService, "publish");
        await appJobRunService.sweep(new Date("2026-12-09T05:00:00.000Z"));
        expect(computePublished).toHaveBeenCalledWith(fake?.computeId);
        expect(await db().appJobRun.findUniqueOrThrow({ where: { id: lost.id } })).toMatchObject({
            status: "FAILED",
            address: null,
        });
        expect(await admitted()).toEqual([]);
    });

    it("keeps the name a run's job had through a rename, a deletion and a new job of that name", async () => {
        const { appId, jobId, workload, servers } = await seed();
        const server = byId(servers, (await owner(workload)).serverId);
        await server.report(server.journal.snapshot());
        const ended = cronRun({ job: jobId, app: appId, state: "SUCCEEDED", exitCode: 0 });
        await server.report(server.journal.heartbeat(undefined, [ended]));
        const job = { schedule: "*/5 * * * *", command: "node report.js", enabled: true, timeoutMinutes: 10 };

        await appJobService.save(appId, { id: jobId, name: "hourly", ...job });
        // Its Server reports the run again, as a heartbeat that was not answered does.
        await server.report(server.journal.heartbeat(undefined, [ended]));
        expect((await appJobService.getView(appId)).runs).toEqual([
            expect.objectContaining({ id: ended.id, cronJobId: jobId, job: "nightly" }),
        ]);

        await appJobService.delete(appId, jobId);
        const other = await appJobService.save(appId, { name: "nightly", ...job });
        const { cronJobs, runs } = await appJobService.getView(appId);
        expect(cronJobs.map(({ id }) => id)).toEqual([other.id]);
        expect(runs).toEqual([expect.objectContaining({ id: ended.id, job: "nightly" })]);
        expect(runs[0]?.cronJobId).toBeUndefined();
    });

    /** A run the job's Server started on its own, recorded from its heartbeat. */
    async function scheduledRun() {
        const { appId, jobId, workload, servers } = await seed();
        const server = byId(servers, (await owner(workload)).serverId);
        await server.report(server.journal.snapshot());
        const runs = (...cronRuns: AgentCronRun[]) => server.report(server.journal.heartbeat(undefined, cronRuns));
        // The Server started it while it could not reach Fastploy, so its first heartbeat back tells of it.
        const running = cronRun({ job: jobId, app: appId });
        await runs(running);
        const cancels = async () => {
            await agentWorkService.deliver(server.id);
            return [...new Map(server.operations("task.cancel").map((item) => [item.id, item])).values()];
        };
        return { appId, jobId, server, runs, running, cancels };
    }

    it("cancels a run its schedule started, without an Alert, and neither the schedule nor Run now waits for it", async () => {
        const { appId, jobId, server, runs, running, cancels } = await scheduledRun();
        expect(await cancels()).toEqual([]);

        await appJobRunService.cancel(running.id);
        // Again, as from a second tab.
        await appJobRunService.cancel(running.id);
        expect((await cancels()).map(({ payload }) => payload)).toEqual([{ id: running.id }]);
        expect(await appJobService.getRun(appId, running.id)).toMatchObject({
            status: "RUNNING",
            cancelRequestedAt: expect.any(Date),
        });
        // A heartbeat on its way meanwhile does not undo it.
        await runs(running);
        await expect(appJobService.runNow(appId, jobId)).rejects.toThrow("This cron job is running.");

        server.streams.logs = () => [{ time: "2026-12-08T03:00:01Z", stream: "stdout", log: "half done" }];
        const finishedAt = "2026-12-08T03:02:00.000Z";
        await runs({ ...running, state: "FAILED", cancelled: true, exitCode: 143, finishedAt });
        const ended = await appJobService.getRun(appId, running.id);
        expect(ended).toMatchObject({ status: "CANCELLED", exitCode: 143 });
        expect(ended?.failure).toBeUndefined();
        await vi.waitFor(async () => expect(await appJobService.getRunLogs(appId, running.id)).toContain("half done"));
        await appJobRunService.sweep(new Date("2026-12-08T04:00:00.000Z"));
        expect(await db().alert.count({ where: { kind: "CRON_JOB_FAILED" } })).toBe(0);

        const next = cronRun({ job: jobId, app: appId, dueAt: "2026-12-08T03:05:00.000Z" });
        await runs(next);
        expect(await appJobService.getRun(appId, next.id)).toMatchObject({ status: "RUNNING" });
        await runs({ ...next, state: "SUCCEEDED", exitCode: 0, finishedAt: "2026-12-08T03:05:09.000Z" });
        await expect(appJobService.runNow(appId, jobId)).resolves.toEqual(expect.any(String));
        expect(await cancels()).toHaveLength(1);
    });

    it("keeps the end of a scheduled run that ended before its cancellation reached it", async () => {
        const { appId, jobId, runs, running } = await scheduledRun();
        await appJobRunService.cancel(running.id);
        await runs({ ...running, state: "SUCCEEDED", exitCode: 0, finishedAt: "2026-12-08T03:00:09.000Z" });
        await appJobRunService.cancel(running.id);
        expect(await appJobService.getRun(appId, running.id)).toMatchObject({ status: "SUCCEEDED", exitCode: 0 });

        const failing = cronRun({ job: jobId, app: appId, dueAt: "2026-12-08T03:05:00.000Z" });
        await runs(failing);
        await appJobRunService.cancel(failing.id);
        const failed = { state: "FAILED" as const, cancelled: false, exitCode: 2 };
        await runs({ ...failing, ...failed, finishedAt: "2026-12-08T03:05:09.000Z" });
        expect(await appJobService.getRun(appId, failing.id)).toMatchObject({ status: "FAILED", exitCode: 2 });
    });

    it("cancels a run of an Agent that does not say what it cancelled yet", async () => {
        const { appId, runs, running } = await scheduledRun();
        await appJobRunService.cancel(running.id);
        await runs({ ...running, state: "FAILED", exitCode: 143, finishedAt: "2026-12-08T03:00:09.000Z" });
        expect(await appJobService.getRun(appId, running.id)).toMatchObject({ status: "CANCELLED" });
    });

    it("cancels a scheduled run once its Server is back, hours later, and one whose Server is gone", async () => {
        const { appId, jobId, server, runs, running, cancels } = await scheduledRun();
        server.reachable = false;
        await appJobRunService.cancel(running.id);
        expect(await cancels()).toEqual([]);
        const hoursAgo = new Date(Date.now() - 5 * 60 * 60_000);
        await db().agentWork.deleteMany({ where: { kind: "task.cancel" } });
        await db().appJobRun.update({ where: { id: running.id }, data: { cancelRequestedAt: hoursAgo } });

        server.reachable = true;
        const [item] = await cancels();
        expect(item?.payload).toEqual({ id: running.id });
        // The Agent refuses an item past its deadline.
        expect(Date.parse(item?.deadline ?? "")).toBeGreaterThan(Date.now());

        const stuck = cronRun({ job: jobId, app: appId, dueAt: "2026-12-08T03:05:00.000Z" });
        await runs(stuck);
        await db().appJobRun.update({ where: { id: stuck.id }, data: { serverId: null } });
        await appJobRunService.cancel(stuck.id);
        // At the run's own time: a sweep a week later deletes it as an old run.
        await appJobRunService.sweep(new Date("2026-12-08T04:00:00.000Z"));
        expect(await appJobService.getRun(appId, stuck.id)).toMatchObject({ status: "CANCELLED" });
    });

    it("ends a scheduled run as cancelled when its Cron job is deleted", async () => {
        const { appId, jobId, runs, running, cancels } = await scheduledRun();
        await appJobService.delete(appId, jobId);
        expect((await cancels()).map(({ payload }) => payload)).toEqual([{ id: running.id }]);
        // The document without the job may reach the Agent first, which then stops the run itself.
        await runs({ ...running, state: "FAILED", cancelled: false, fenced: true, exitCode: 143 });
        expect(await appJobService.getRun(appId, running.id)).toMatchObject({ status: "CANCELLED" });
    });

    it("reads the output of runs a Server reported while it could not be read, once it can, as after an outage", async () => {
        const { appId, jobId, workload, servers } = await seed();
        const server = byId(servers, (await owner(workload)).serverId);
        await server.report(server.journal.snapshot());
        const ran = { state: "SUCCEEDED" as const, exitCode: 0, finishedAt: "2026-12-08T03:00:51.000Z" };
        const run = cronRun({ job: jobId, app: appId, ...ran });
        const lost = cronRun({
            job: jobId,
            app: appId,
            dueAt: "2026-12-08T03:01:00.000Z",
            state: "FAILED",
            lost: true,
        });
        const line = (log: string) => ({ time: "2026-12-08T03:00:01Z", stream: "stdout" as const, log });
        server.streams.logs = (id) => (id === run.id ? [line("start"), line("end")] : 404);

        // The Server's heartbeat comes back before its session: its runs' output cannot be read yet.
        server.reachable = false;
        await server.report(server.journal.heartbeat(undefined, [run, lost]));
        expect(await db().appJobRun.findUniqueOrThrow({ where: { id: run.id } })).toMatchObject({
            status: "SUCCEEDED",
            output: null,
        });

        server.reachable = true;
        await appJobRunService.sweep(new Date("2026-12-08T04:00:00.000Z"));
        expect((await db().appJobRun.findUniqueOrThrow({ where: { id: run.id } })).output).toContain("start");
        // A lost run has no output to read.
        expect(server.streamRequests.map(({ replica }) => replica)).not.toContain(lost.id);
    });

    it("keeps one skipped record of a due time two Servers skipped, as across a move off a Server cut off", async () => {
        const { appId, jobId, servers } = await seed();
        const dueAt = "2026-12-08T03:05:00.000Z";
        const skipped = (error: string) =>
            cronRun({ job: jobId, app: appId, dueAt, state: "SKIPPED", startedAt: null, error });
        for (const server of servers) await server.report(server.journal.snapshot());
        const [old, next] = servers;
        await old?.report(old.journal.heartbeat(undefined, [skipped("the lease expired")]));
        await next?.report(next.journal.heartbeat(undefined, [skipped("more than 5 minutes late")]));

        expect(await db().appJobRun.findMany({ where: { cronJobId: jobId, dueAt: new Date(dueAt) } })).toEqual([
            expect.objectContaining({ status: "SKIPPED", failure: "the lease expired" }),
        ]);
    });

    it("sends a stopped App's jobs to no Server, and keeps their owner for when it starts", async () => {
        const { appId, jobId, workload, servers } = await seed();
        const server = byId(servers, (await owner(workload)).serverId);
        const app = await appService.getExtendedById(appId);
        await deploymentService.stopApp(app);
        const stopped = await cronJobsOf(server);
        expect(stopped?.cronJobs).toEqual([]);
        expect(stopped?.ownership).toContainEqual({ workload, epoch: 1 });
        await expect(appJobService.setEnabled(appId, jobId, false)).resolves.toBeDefined();
        expect(await owner(workload)).toMatchObject({ serverId: server.id, epoch: 1 });

        // A deleted job leaves its Server's document.
        await appJobService.delete(appId, jobId);
        expect(await db().workloadOwnership.findUnique({ where: { workload } })).toBeNull();
        expect((await cronJobsOf(server))?.ownership).not.toContainEqual(expect.objectContaining({ workload }));
    });

    it("shows the latest run of each Cron job on a busy App", async () => {
        const { appId, jobId } = await seed();
        const fast = await db().appCronJob.create({
            data: { appId, name: "frequent", schedule: "* * * * *", command: "true" },
        });
        const started = Date.now() - 60000;
        const runs = Array.from({ length: 501 }, (_, index) => ({
            appId,
            cronJobId: index === 0 ? jobId : fast.id,
            trigger: "SCHEDULE",
            command: "true",
            startedAt: new Date(started - (500 - index) * 60000),
            status: index === 0 ? "FAILED" : "SUCCEEDED",
        }));
        await db().appJobRun.createMany({ data: runs });
        const listed = await appJobService.listCronJobs(appId);
        expect(listed.find((row) => row.id === jobId)?.lastRun?.status).toBe("FAILED");
    });
});

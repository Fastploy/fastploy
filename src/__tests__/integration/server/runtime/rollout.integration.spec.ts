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

import type { Server } from "node:http";
import { openTestSession } from "@/__tests__/agent-identity-test.utils";
import { type FakeServer, startFakeAgent } from "@/__tests__/fake-agent.utils";
import {
    type FakeImage,
    type FakeRegistryState,
    setFakeRegistry,
    startFakeRegistry,
} from "@/__tests__/fake-registry.utils";
import { createPrismaTestContext, createTestProjectAndEnvironment } from "@/__tests__/prisma-test.utils";
import appService from "@/server/apps/app.service";
import agentWorkService from "@/server/compute/agent-work.service";
import computeDecommissionService from "@/server/compute/compute-decommission.service";
import computeServerService from "@/server/compute/compute-server.service";
import systemUpdateService from "@/server/compute/system-update.service";
import deploymentService from "@/server/deployments/deployment.service";
import deploymentCancelService from "@/server/deployments/deployment-cancel.service";
import deploymentLiveStatusService from "@/server/deployments/deployment-live-status.service";
import { dlog } from "@/server/deployments/deployment-logs.service";
import appDomainService from "@/server/domains/app-domain.service";
import cloudflareCacheService from "@/server/domains/cloudflare-cache.service";
import endpointsPort from "@/server/runtime/endpoints.port";
import netConfigService from "@/server/runtime/net-config.service";
import placementService from "@/server/runtime/placement.service";
import rolloutService from "@/server/runtime/rollout.service";
import { closeListenConnection } from "@/server/signals/notify";
import { rolloutSignal } from "@/server/signals/rollout.signal";
import { liveChanges } from "@/server/utils/live-changes.utils";
import type { AgentCapability } from "@/shared/agent-protocol/v1/capabilities";
import { netConfigZodModel } from "@/shared/agent-protocol/v1/net";
import type { AgentContainerStatus, AgentRuntimeStats } from "@/shared/agent-protocol/v1/runtime";
import { workloadsDesiredZodModel } from "@/shared/agent-protocol/v1/runtime";
import { DeploymentFailedException } from "@/shared/model/service.exception.model";
import { required } from "@/shared/utils/required.utils";
import autoscalerService from "@/worker/jobs/autoscaler.service";
import runtimeReconcilerService from "@/worker/jobs/runtime-reconciler.service";
import { ServerHealthService } from "@/worker/jobs/server-health.service";

const v1: FakeImage = { ports: ["3000/tcp"], revision: 1 };
const v2: FakeImage = { ports: ["3000/tcp"], revision: 2 };
const registry = (web: FakeImage): FakeRegistryState => ({
    hosts: {
        "ghcr.io": { repositories: { "acme/web": { private: false, tags: { latest: web } } } },
        "registry.example.com": { down: true },
    },
});

type Replica = ReturnType<typeof workloadsDesiredZodModel.parse>["replicas"][number];
/** How a Replica's container behaves on the fake Agent: its status, from its spec. */
type Behaviour = (replica: Replica) => Partial<AgentContainerStatus>;

const MINUTE_AGO = () => new Date(Date.now() - 60_000).toISOString();
/** A container that started and passed its checks a minute ago. */
const healthy: Behaviour = () => ({
    phase: "RUNNING",
    ready: true,
    startedAt: MINUTE_AGO(),
    readySince: MINUTE_AGO(),
});
const crashing: Behaviour = () => ({
    phase: "BACKOFF",
    ready: false,
    restarts: 3,
    crashes: 3,
    message: "The container exited with code 1; it starts again in 40s.",
    lastExit: {
        code: 1,
        signal: null,
        oomKilled: false,
        finishedAt: new Date().toISOString(),
        output: "Error: cannot connect",
    },
});
const starting: Behaviour = () => ({ phase: "STARTING", ready: false, startedAt: new Date().toISOString() });

/**
 * The rollout executor against PostgreSQL and the FakeAgent: image Apps deploy through the real
 * deploy path, the worker's passes write Replicas and wake the Servers, each fake Agent applies its workloads document
 * and reports its containers, and the next pass acts only on what the Agents applied.
 */
// Each test drives the worker, the reconciler and the fake Agents through whole deploys, round by round: a few seconds
// alone, past Vitest's 20 on a busy CI machine, so each has a minute.
describe("rollouts on the runtime", { timeout: 60_000 }, () => {
    const ctx = createPrismaTestContext("runtime-rollout");
    const db = () => ctx.getDataAccess().client;
    let registryServer: Server;
    let fake: Awaited<ReturnType<typeof startFakeAgent>> | undefined;
    // The rollout decides whether to purge; the purge itself is Cloudflare's and has its own spec.
    const afterRollout = vi.spyOn(cloudflareCacheService, "afterRollout");
    const purgeApp = vi.spyOn(cloudflareCacheService, "purgeApp").mockResolvedValue(undefined);

    /** The Deployments whose cache was purged once `rollouts` finished rollouts asked, in order. */
    async function purgedAfter(rollouts: number) {
        await vi.waitFor(() => expect(afterRollout).toHaveBeenCalledTimes(rollouts));
        await Promise.all(afterRollout.mock.results.map(({ value }) => value));
        return purgeApp.mock.calls.map(([, deploymentId]) => deploymentId);
    }

    beforeAll(async () => {
        registryServer = await startFakeRegistry(registry(v1));
    });
    afterAll(async () => {
        registryServer.close();
        await closeListenConnection();
    });
    beforeEach(() => {
        vi.clearAllMocks();
        setFakeRegistry(registry(v1));
        vi.stubEnv("BETTER_AUTH_SECRET", "runtime-rollout-integration-secret");
        vi.stubEnv("FP_PLATFORM_DOMAIN", "fastploy.test");
        vi.stubEnv("FP_AGENT_GATEWAY_KEY", "runtime-rollout-integration-gateway-key-1");
    });
    afterEach(async () => {
        await fake?.close();
        vi.unstubAllEnvs();
        endpointsPort.boundMs = 10_000;
    });

    /** `servers` Servers that take Apps (and `capabilities`), and an image App with `replicas` Replicas. */
    async function seed(replicas = 2, capabilities: AgentCapability[] = ["workloads"], servers = 2) {
        fake = await startFakeAgent({ servers, capabilities });
        await db().computeNode.updateMany({
            where: { computeId: fake.computeId },
            data: { cpuMillis: 4000, memoryBytes: BigInt(8 * 1024 ** 3) },
        });
        const compute = await db().compute.findUniqueOrThrow({ where: { id: fake.computeId } });
        const { project, environment } = await createTestProjectAndEnvironment(
            "Rollouts",
            compute.organizationId,
            compute.id,
        );
        const app = await appService.save({
            name: "web",
            projectId: project.id,
            environmentId: environment.id,
            sourceType: "CONTAINER",
            containerImageSource: "ghcr.io/acme/web:latest",
            replicas,
        });
        return { appId: app.id, servers: fake.servers };
    }

    const deliveries = new Map<string, Promise<unknown>>();
    /**
     * A delivery asked for while another runs returns before the Agent has its current document, so each waits for the
     * one before: an Agent reports on what it was last sent, even while `entrances` delivers on its own.
     */
    async function deliver(serverId: string) {
        const before = deliveries.get(serverId);
        const delivery = Promise.allSettled([before]).then(() => agentWorkService.deliver(serverId));
        deliveries.set(serverId, delivery);
        await delivery;
    }

    /** Each Agent takes its pending documents, keeps the latest, and reports its containers as `behave` says. */
    async function agentsApply(servers: FakeServer[], behave: (replica: Replica) => Behaviour) {
        for (const server of servers) {
            await deliver(server.id);
            const document = server.latest("workloads.desired");
            if (!document) continue;
            const { replicas } = workloadsDesiredZodModel.parse(document.payload);
            server.journal.revision = document.revision;
            const changes: { replica: string; container: AgentContainerStatus | null }[] = replicas.map((replica) => ({
                replica: replica.id,
                container: container(server, replica, behave),
            }));
            for (const id of server.journal.containers.keys())
                if (!replicas.some((replica) => replica.id === id)) changes.push({ replica: id, container: null });
            const sent = await server.report(server.journal.events(changes));
            if (sent.status === 409) await server.report(server.journal.snapshot());
            await server.report(server.journal.heartbeat());
        }
    }

    /**
     * A test that asks whether an entrance still balances over a Replica's address must never find another Replica's
     * there.
     */
    function container(
        server: FakeServer,
        replica: Replica,
        behave: (replica: Replica) => Behaviour,
    ): AgentContainerStatus {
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
        const status = { ...base, ...behave(replica)(replica) };
        return { ...status, address: status.ready ? server.addressOf(replica.id) : null };
    }

    /** The drain time passes for every Replica out of rotation. */
    const drainPasses = () =>
        db().replica.updateMany({
            where: { desiredState: "DRAIN" },
            data: { drainingAt: new Date(Date.now() - 60_000) },
        });

    /** Replicas the proxy routes to: in RUN and ready. */
    const serving = (appId: string) => db().replica.count({ where: { appId, desiredState: "RUN", ready: true } });

    /**
     * Runs the worker's passes, the Agents applying each step, until the App has no open rollout; `check` runs after
     * every step, and the deploys a failed rollout rolls back to are run too, as the worker does.
     */
    async function settle(appId: string, behave: (replica: Replica) => Behaviour, check?: () => Promise<void>) {
        for (let round = 0; round < 40; round++) {
            for (const deploymentId of await rolloutService.follow(appId))
                await deploymentCancelService.rollBackStopped(appId, deploymentId);
            await check?.();
            await agentsApply(fake?.servers ?? [], behave);
            await check?.();
            await drainPasses();
            const open = await db().rollout.count({ where: { appId, endedAt: null } });
            if (open === 0) return;
        }
        throw new Error("The rollout did not end within 40 rounds.");
    }

    const deployment = (id: string) => db().appDeployment.findUniqueOrThrow({ where: { id } });
    const liveReplicas = (appId: string) =>
        db().replica.findMany({ where: { appId, desiredState: { not: "STOP" } }, orderBy: { id: "asc" } });
    it("deploys an image App across the Servers, then redeploys it without a moment unavailable", async () => {
        const { appId, servers } = await seed(2);
        const first = await appService.buildAndDeploy(appId);
        await settle(appId, () => healthy);
        expect(await deployment(first)).toMatchObject({ status: "APPLIED", failedStage: null });
        const running = await liveReplicas(appId);
        expect(running).toHaveLength(2);
        // Spread: one Replica on each Server.
        expect(new Set(running.map(({ serverId }) => serverId)).size).toBe(2);
        expect(servers.every((server) => server.latest("workloads.desired"))).toBe(true);
        expect(dlog).toHaveBeenCalledWith(first, "Rollout finished: every Replica runs this Deployment.");
        expect(await purgedAfter(1)).toEqual([first]);

        setFakeRegistry(registry(v2));
        const second = await appService.buildAndDeploy(appId);
        let least = Number.POSITIVE_INFINITY;
        await settle(
            appId,
            () => healthy,
            async () => {
                least = Math.min(least, await serving(appId));
            },
        );
        // Start before stop: the two Replicas the App runs served throughout.
        expect(least).toBe(2);
        expect(await deployment(second)).toMatchObject({ status: "APPLIED" });
        const now = await liveReplicas(appId);
        expect(now.map(({ deploymentId }) => deploymentId)).toEqual([second, second]);
        // The old version's Replicas are gone with their logs once the new one finished and their containers stopped.
        await rolloutService.tidy();
        expect(await db().replica.count({ where: { appId, deploymentId: first } })).toBe(0);
        const history = await deploymentService.getDeploymentHistory(appId);
        expect(history.map(({ deploymentId, status }) => [deploymentId, status])).toEqual([
            [second, "DEPLOYED"],
            [first, "SHUTDOWN"],
        ]);
        expect(await purgedAfter(2)).toEqual([first, second]);
    });

    it("keeps the last old Replica in the network document while its container finishes its work", async () => {
        const { appId } = await seed(1);
        const first = await appService.buildAndDeploy(appId);
        await settle(appId, () => healthy);
        setFakeRegistry(registry(v2));
        await appService.buildAndDeploy(appId);
        const old = () => db().replica.findFirst({ where: { appId, deploymentId: first } });
        const members = async () => {
            const { document } = await netConfigService.desiredFor(fake?.computeId ?? "");
            return document.isolation.members.map(({ address }) => address);
        };
        const stopping: { address: string | null; member: boolean }[] = [];
        await settle(
            appId,
            () => healthy,
            async () => {
                const replica = await old();
                if (replica?.desiredState !== "STOP" || replica.phase !== "RUNNING") return;
                // Its container still runs, so tidying leaves it.
                await rolloutService.tidy();
                const { address } = replica;
                stopping.push({ address, member: !!address && !!(await old()) && (await members()).includes(address) });
            },
        );
        expect(stopping).toEqual([{ address: expect.any(String), member: true }]);
        // Its Server reported it stopped.
        await rolloutService.tidy();
        expect(await old()).toBeNull();
        expect(await members()).not.toContain(stopping[0]?.address);
    });

    it("puts a new App's domains live as its first Deployment becomes available, not at the next reconcile", async () => {
        const { appId } = await seed(1);
        // One that waited for a deploy, and a generated domain created with the App, never checked yet.
        const { id: waiting } = await db().appDomain.create({
            data: { appId, hostname: "web.fastploy.test", port: 3000, status: "WAITING_FOR_DEPLOYMENT" },
        });
        const { id: generated } = await db().appDomain.create({
            data: { appId, hostname: "web-2.fastploy.test", port: 3000 },
        });
        // Its DNS and certificate are another spec's; here they are in place.
        const lookUp = vi
            .spyOn(appDomainService as unknown as { evaluate: () => Promise<unknown> }, "evaluate")
            .mockImplementation(async () => {
                const ready = await serving(appId);
                return [ready > 0 ? "ACTIVE" : "WAITING_FOR_DEPLOYMENT", null];
            });
        const published = vi.spyOn(liveChanges, "publish");
        onTestFinished(() => {
            lookUp.mockRestore();
            published.mockRestore();
        });

        await appService.buildAndDeploy(appId);
        await settle(appId, () => healthy);

        const statuses = () => db().appDomain.findMany({ where: { appId }, orderBy: { hostname: "asc" } });
        await vi.waitFor(async () =>
            expect((await statuses()).map(({ id, status }) => [id, status])).toEqual([
                [generated, "ACTIVE"],
                [waiting, "ACTIVE"],
            ]),
        );
        expect(published).toHaveBeenCalledWith({ topic: "app", id: appId, projectId: expect.any(String) });
    });

    /**
     * The Servers hold back their network documents while `held` says so, and otherwise take every pending item as
     * the worker's delivery does: what the rollout's wait for the entrances sees.
     */
    function entrances(servers: FakeServer[], inspect?: () => Promise<void>) {
        const state = { held: false, stopped: false };
        for (const server of servers) {
            const answer = server.answer;
            server.answer = (item) => (state.held && item.kind === "net.config" ? 503 : answer(item));
        }
        const delivering = (async () => {
            while (!state.stopped) {
                for (const server of servers) {
                    await inspect?.();
                    await deliver(server.id);
                }
                await new Promise((resolve) => setImmediate(resolve));
            }
        })();
        return Object.assign(state, {
            stop: async () => {
                state.stopped = true;
                await delivering;
            },
        });
    }

    const replicaOf = (id: string) => db().replica.findUniqueOrThrow({ where: { id } });

    it("starts an old Replica's drain time only once every entrance applied its removal, and stops it after", async () => {
        const { appId, servers } = await seed(1, ["workloads", "net"]);
        const ack = entrances(servers);
        // Only the entrances end the wait, however long a loaded machine takes.
        endpointsPort.boundMs = 60 * 60_000;
        try {
            await appService.buildAndDeploy(appId);
            await settle(appId, () => healthy);
            const { id: old } = required((await liveReplicas(appId))[0]);
            setFakeRegistry(registry(v2));
            const second = await appService.buildAndDeploy(appId);
            await rolloutService.follow(appId);
            await agentsApply(servers, () => healthy);

            // The new Replica is available: the pass takes the old one out of rotation and waits for the entrances.
            ack.held = true;
            let passed = false;
            const pass = rolloutService.follow(appId).then(() => {
                passed = true;
            });
            await vi.waitFor(async () => expect((await replicaOf(old)).desiredState).toBe("DRAIN"), {
                timeout: 5_000,
            });
            const written = (await replicaOf(old)).drainingAt ?? new Date(0);
            expect(passed).toBe(false);

            const acknowledged = new Date();
            ack.held = false;
            await pass;
            const drained = await replicaOf(old);
            // Out of rotation everywhere, the drain time starts: the Replica is not stopped before it passes.
            expect(drained.desiredState).toBe("DRAIN");
            expect(drained.drainingAt?.getTime()).toBeGreaterThan(written.getTime());
            expect(drained.drainingAt?.getTime()).toBeGreaterThanOrEqual(acknowledged.getTime());
            expect(dlog).toHaveBeenCalledWith(
                expect.any(String),
                `Took Replica ${old} out of rotation on every entrance; stopping in 5s.`,
            );
            // Each entrance applied the network document that left the drained Replica out.
            for (const server of servers) {
                const { netAppliedRevision } = await db().computeNode.findUniqueOrThrow({ where: { id: server.id } });
                expect(netAppliedRevision).toBe(server.latest("net.config")?.revision);
            }

            // A drain time no loaded machine outlasts, so the next pass sees it still running.
            await db().rollout.updateMany({ where: { appId, endedAt: null }, data: { drainSeconds: 60 * 60 } });
            await agentsApply(servers, () => healthy);
            await rolloutService.follow(appId);
            expect((await replicaOf(old)).desiredState).toBe("DRAIN");
            // Once it passed, the Replica stops and the rollout finishes; it is removed once its container is gone.
            await db().replica.update({ where: { id: old }, data: { drainingAt: new Date(0) } });
            await rolloutService.follow(appId);
            expect((await replicaOf(old)).desiredState).toBe("STOP");
            await agentsApply(servers, () => healthy);
            await rolloutService.tidy();
            expect(await db().replica.findUnique({ where: { id: old } })).toBeNull();
            expect(await deployment(second)).toMatchObject({ status: "APPLIED" });
        } finally {
            await ack.stop();
        }
    });

    it("keeps draining Replicas serving until late entrances acknowledge the removal", async () => {
        const { appId, servers } = await seed(1, ["workloads", "net"]);
        const names = await db().computeNode.findMany({ where: { id: { in: servers.map(({ id }) => id) } } });
        const late = names
            .map(({ name }) => name)
            .sort()
            .join(", ");
        const ack = entrances(servers);
        try {
            await appService.buildAndDeploy(appId);
            await settle(appId, () => healthy);
            setFakeRegistry(registry(v2));
            await appService.buildAndDeploy(appId);
            await rolloutService.follow(appId);
            // Held before the new Replica is reported available: a Server's report can start the pass that takes the
            // old one out of rotation while agentsApply still reports the other Server.
            ack.held = true;
            endpointsPort.boundMs = 300;
            // A pass a report started may still wait for the entrances when follow returns.
            await vi.waitFor(
                async () => {
                    await agentsApply(servers, () => healthy);
                    await rolloutService.follow(appId);
                    expect(dlog).toHaveBeenCalledWith(
                        expect.any(String),
                        expect.stringMatching(
                            new RegExp(
                                `^\\[WARN\\] Took Replica \\S+ out of rotation; Servers ${late} did not apply it within 10s`,
                            ),
                        ),
                    );
                },
                { timeout: 20_000 },
            );
            expect(await db().replica.count({ where: { appId, desiredState: "DRAIN", drainingAt: null } })).toBe(1);
            ack.held = false;
            await vi.waitFor(
                async () => {
                    await rolloutService.follow(appId);
                    expect(
                        await db().replica.count({
                            where: { appId, desiredState: "DRAIN", drainingAt: { not: null } },
                        }),
                    ).toBe(1);
                },
                { timeout: 20000 },
            );
        } finally {
            await ack.stop();
        }
        expect(await db().replica.count({ where: { appId, desiredState: "DRAIN", drainingAt: { not: null } } })).toBe(
            1,
        );
    });

    it("fails a crashing new version at its rollout and rolls back, the old version serving throughout", async () => {
        const { appId } = await seed(2);
        const first = await appService.buildAndDeploy(appId);
        await settle(appId, () => healthy);
        setFakeRegistry(registry(v2));
        const second = await appService.buildAndDeploy(appId);
        const secondDigest = (await deployment(second)).imageDigest ?? "";
        let least = Number.POSITIVE_INFINITY;
        await settle(
            appId,
            (replica) => (replica.spec.image.endsWith(secondDigest) ? crashing : healthy),
            async () => {
                least = Math.min(least, await serving(appId));
            },
        );
        expect(least).toBe(2);
        expect(await deployment(second)).toMatchObject({
            status: "ERROR",
            failedStage: "ROLLOUT",
            errorMessage: expect.stringContaining("exit"),
        });
        expect(dlog).toHaveBeenCalledWith(second, "Last output of the failed Replica:");
        // The rollback is a Deployment of the first one's settings and image, rolled out in turn.
        const rollback = await db().appDeployment.findFirstOrThrow({ where: { appId, trigger: "rollback" } });
        await settle(appId, () => healthy);
        expect(await deployment(rollback.id)).toMatchObject({
            status: "APPLIED",
            imageDigest: (await deployment(first)).imageDigest,
        });
        expect((await liveReplicas(appId)).every(({ deploymentId }) => deploymentId === rollback.id)).toBe(true);
        // The failed rollout purged nothing; the rollback put another image live and did.
        expect(await purgedAfter(2)).toEqual([first, rollback.id]);
    });

    it("lists and counts the Replicas that serve on after a rollout to another count failed", async () => {
        const { appId } = await seed(2);
        await appService.buildAndDeploy(appId);
        await settle(appId, () => healthy);
        await appService.save({ id: appId, replicas: 1 });
        setFakeRegistry(registry(v2));
        const second = await appService.buildAndDeploy(appId);
        const secondDigest = (await deployment(second)).imageDigest ?? "";
        const behave = (replica: Replica) => (replica.spec.image.endsWith(secondDigest) ? starting : healthy);
        for (let round = 0; round < 4; round++) {
            await rolloutService.follow(appId);
            await agentsApply(fake?.servers ?? [], behave);
        }
        // Its new Replica never gets ready by the deadline: the rollout fails, and the old version serves on.
        await db().rollout.updateMany({ where: { appId, endedAt: null }, data: { progressDeadlineSeconds: 0 } });
        expect(await rolloutService.follow(appId)).toEqual([]);
        expect(await deployment(second)).toMatchObject({ status: "ERROR" });

        // At the count of the rollout whose Replicas serve, never the failed one's, with the list and the count agreed.
        const [status] = await deploymentLiveStatusService.statusOf([appId]);
        expect(status).toMatchObject({ replicas: 2, readyReplicas: await serving(appId) });
        expect(status?.placement?.filter(({ ready }) => ready)).toHaveLength(await serving(appId));

        // The failed Replica stays, with its logs, until another rollout finishes.
        await agentsApply(fake?.servers ?? [], behave);
        await rolloutService.tidy();
        const failed = await db().replica.findMany({ where: { appId, deploymentId: second } });
        expect(failed).toMatchObject([{ desiredState: "STOP", phase: "STOPPED" }]);
    });

    it("says why a Replica is not ready once its start passed, once per problem, and fails one that listens elsewhere for a minute", async () => {
        const { appId } = await seed(1);
        // Its domain gives it the default readiness check on port 3000, with no startup check.
        await db().appDomain.create({ data: { appId, hostname: "web.fastploy.test", port: 3000 } });
        const failing =
            (failure: string, startedAt: () => string): Behaviour =>
            () => ({
                phase: "RUNNING",
                ready: false,
                startedAt: startedAt(),
                message: `The readiness check fails: ${failure}`,
            });
        const refused = (ports: string) =>
            `nothing answers on port 3000 (dial tcp 127.0.0.1:3000: connect: connection refused); the container listens on ${ports}`;
        const deploymentId = await appService.buildAndDeploy(appId);
        // Read as each report is made, so a slow run never ages them.
        const now = () => new Date().toISOString();
        // Past the start grace, within the minute a Replica may listen elsewhere.
        const started = () => new Date(Date.now() - 40_000).toISOString();
        const rounds = async (behaviours: Behaviour[]) => {
            for (const behaviour of behaviours) {
                await rolloutService.follow(appId);
                await agentsApply(fake?.servers ?? [], () => behaviour);
            }
            await rolloutService.follow(appId);
        };
        const warned = () =>
            vi
                .mocked(dlog)
                .mock.calls.filter(([, line]) => line.startsWith("[WARN] Replica"))
                .map(([, line]) => line);
        // Every App answers on no port, and fails its Health Check, for a moment as it starts.
        await rounds([
            failing(refused("no TCP port"), now),
            failing("sh exited with code 1", now),
            failing(refused("9229"), now),
        ]);
        expect(warned()).toEqual([]);
        await rounds([failing(refused("no TCP port"), started), failing(refused("no TCP port"), started)]);
        // A check whose output changes each time is still one problem.
        await rounds([
            failing("sh exited with code 1: ts=1", started),
            failing("sh exited with code 1: ts=2", started),
            failing(refused("9229"), started),
        ]);
        expect(await deployment(deploymentId)).toMatchObject({ status: "DEPLOYING" });
        expect(warned()).toEqual([
            expect.stringMatching(
                /is not ready yet: No Replica accepts connections on port 3000\. .* The rollout fails if it is not ready within 5 minutes of its last progress\.$/,
            ),
            expect.stringMatching(
                /is not ready yet: A Replica fails its Health Check\. The rollout fails if it is not ready within 5 minutes of its last progress\.\nThe Health Check said: ts=1$/,
            ),
            // It fails sooner than the deadline by itself, so the line names none.
            expect.stringMatching(/is not ready yet: A Replica listens on port 9229, not 3000\. .*0\.0\.0\.0:3000\.$/),
        ]);
        await settle(appId, () => failing(refused("8080"), MINUTE_AGO));
        expect(await deployment(deploymentId)).toMatchObject({
            status: "ERROR",
            failedStage: "ROLLOUT",
            errorMessage:
                "A Replica listens on port 8080, not 3000. Change the App's port to 8080, or make the App listen on 0.0.0.0:3000.",
        });
    });

    it("fails a server error its startup check keeps getting after a minute, and every reading says so at once", async () => {
        const { appId } = await seed(1);
        await db().app.update({
            where: { id: appId },
            data: { healthChechHttpGetPath: "/health", healthCheckHttpPort: 3000 },
        });
        const answering500 =
            (startedAt: string): Behaviour =>
            () => ({
                phase: "STARTING",
                ready: false,
                startedAt,
                message: "The startup check fails: GET /health on port 3000 answered 500: Internal Server Error",
            });
        const deploymentId = await appService.buildAndDeploy(appId);
        await rolloutService.follow(appId);
        await agentsApply(fake?.servers ?? [], () => answering500(new Date().toISOString()));
        await rolloutService.follow(appId);
        expect(await deployment(deploymentId)).toMatchObject({ status: "DEPLOYING" });

        // The Deployment has failed before the entrances are told to stop its Replica.
        const atStop: string[] = [];
        const changed = endpointsPort.changed.bind(endpointsPort);
        const spy = vi.spyOn(endpointsPort, "changed").mockImplementation(async (computeId) => {
            atStop.push((await deployment(deploymentId)).status);
            return changed(computeId);
        });
        onTestFinished(() => spy.mockRestore());
        await settle(appId, () => answering500(MINUTE_AGO()));

        const words =
            "Health Check on /health returns 500, a server error. Check the App's logs, or give the Health Check a longer Start period if the App needs longer to start.";
        expect(atStop.at(-1)).toBe("ERROR");
        expect(await deployment(deploymentId)).toMatchObject({
            status: "ERROR",
            failedStage: "ROLLOUT",
            errorMessage: words,
        });
        expect(dlog).toHaveBeenCalledWith(deploymentId, `[ERROR] Rollout failed: ${words}`);
        const [live] = await deploymentLiveStatusService.statusOf([appId]);
        expect(live).toMatchObject({ deploymentId, deploymentStatus: "ERROR", errorMessage: words });
        expect(await deploymentService.getDeploymentHistoryEntryById(appId, deploymentId)).toMatchObject({
            status: "ERROR",
            errorMessage: words,
        });
        await expect(deploymentCancelService.cancel(appId, deploymentId, "Ada")).rejects.toThrow(
            "This Deployment already failed.",
        );
    });

    it("fails a Roll back whose Health Check keeps getting a server error as a deploy fails, never leaving it waiting", async () => {
        const { appId } = await seed(1);
        await db().app.update({
            where: { id: appId },
            data: { healthChechHttpGetPath: "/health", healthCheckHttpPort: 3000 },
        });
        const first = await appService.buildAndDeploy(appId);
        await settle(appId, () => healthy);
        setFakeRegistry(registry(v2));
        const second = await appService.buildAndDeploy(appId);
        await settle(appId, () => healthy);
        expect(await deployment(second)).toMatchObject({ status: "APPLIED" });

        // The first version answers 500 on its Health Check since, as when the database it needs is gone.
        const firstImage = (await deployment(first)).imageDigest ?? "";
        const answering500: Behaviour = () => ({
            phase: "STARTING",
            ready: false,
            startedAt: MINUTE_AGO(),
            message: "The startup check fails: GET /health on port 3000 answered 500: Internal Server Error",
        });
        const rollback = await appService.redeployPrevious(appId, first, { trigger: "rollback", triggeredBy: "Ada" });
        let least = Number.POSITIVE_INFINITY;
        await settle(
            appId,
            (replica) => (replica.spec.image.endsWith(firstImage) ? answering500 : healthy),
            async () => {
                least = Math.min(least, await serving(appId));
            },
        );

        const words =
            "Health Check on /health returns 500, a server error. Check the App's logs, or give the Health Check a longer Start period if the App needs longer to start.";
        expect(await deployment(rollback)).toMatchObject({
            status: "ERROR",
            failedStage: "ROLLOUT",
            errorMessage: words,
        });
        expect(dlog).toHaveBeenCalledWith(rollback, `[ERROR] Rollout failed: ${words}`);
        expect(await deploymentService.getDeploymentHistoryEntryById(appId, rollback)).toMatchObject({
            status: "ERROR",
            errorMessage: words,
        });
        // The version it replaced serves throughout, and no Deployment of the App is left waiting.
        expect(least).toBe(1);
        expect(
            await db().appDeployment.count({
                where: { appId, status: { in: ["PENDING", "BUILDING", "DEPLOYING"] } },
            }),
        ).toBe(0);
        const [live] = await deploymentLiveStatusService.statusOf([appId]);
        // As after a failed deploy: the failed request with its reason, over the version still serving.
        expect(live).toMatchObject({
            deploymentId: rollback,
            deploymentStatus: "ERROR",
            errorMessage: words,
            readyReplicas: 1,
        });
    });

    it("tells the Servers to stop a failed rollout's Replicas even when recording its failure fails", async () => {
        const { appId } = await seed(1);
        const deploymentId = await appService.buildAndDeploy(appId);
        await rolloutService.follow(appId);
        await agentsApply(fake?.servers ?? [], () => crashing);
        vi.mocked(dlog).mockImplementation(async (_id, line) => {
            if (line.startsWith("[ERROR] Rollout failed")) throw new Error("the log is down");
        });
        const changed = vi.spyOn(endpointsPort, "changed");
        onTestFinished(() => {
            vi.mocked(dlog).mockReset();
            changed.mockRestore();
        });

        await expect(rolloutService.follow(appId)).rejects.toThrow("the log is down");

        expect(await deployment(deploymentId)).toMatchObject({ status: "ERROR" });
        expect(changed).toHaveBeenCalled();
        expect(await liveReplicas(appId)).toEqual([]);
    });

    it("stops a superseded version's Replicas at once, and a cancel puts the previous version back", async () => {
        const { appId } = await seed(1);
        const first = await appService.buildAndDeploy(appId);
        await settle(appId, () => healthy);
        setFakeRegistry(registry(v2));
        const second = await appService.buildAndDeploy(appId);
        await rolloutService.follow(appId);
        const firstDigest = (await deployment(first)).imageDigest ?? "";
        await agentsApply(fake?.servers ?? [], (replica) =>
            replica.spec.image.endsWith(firstDigest) ? healthy : starting,
        );
        const secondReplicas = await db().replica.findMany({ where: { deploymentId: second } });
        expect(secondReplicas).toHaveLength(1);

        // A third deploy replaces the second before it served: its Replica stops at the next pass.
        const third = await appService.buildAndDeploy(appId);
        expect(await deployment(second)).toMatchObject({ status: "SUPERSEDED" });
        await rolloutService.follow(appId);
        expect(await db().replica.findUniqueOrThrow({ where: { id: secondReplicas[0]?.id ?? "" } })).toMatchObject({
            desiredState: "STOP",
        });

        // Cancelling the third rolls the App back to the first, which kept serving meanwhile.
        await deploymentCancelService.cancel(appId, third, "Ada");
        expect(await deployment(third)).toMatchObject({ status: "CANCELLED", cancelledBy: "Ada" });
        const restored = await db().appDeployment.findFirstOrThrow({ where: { appId, trigger: "cancel" } });
        let least = Number.POSITIVE_INFINITY;
        await settle(
            appId,
            () => healthy,
            async () => {
                least = Math.min(least, await serving(appId));
            },
        );
        expect(least).toBeGreaterThanOrEqual(1);
        expect(await deployment(restored.id)).toMatchObject({ status: "APPLIED" });
        expect((await deployment(restored.id)).imageDigest).toBe((await deployment(first)).imageDigest);
    });

    it("resumes an open rollout from its rows on the worker's tick, as after a restart", async () => {
        const { appId } = await seed(1);
        const id = await appService.buildAndDeploy(appId);
        // No pass ran in this process: the tick finds the open rollout and carries it on.
        for (let round = 0; round < 6; round++) {
            await runtimeReconcilerService.tick();
            await agentsApply(fake?.servers ?? [], () => healthy);
        }
        expect(await deployment(id)).toMatchObject({ status: "APPLIED" });
    });

    it("restarts the Deployment the App runs as a new rollout, and stops and starts it", async () => {
        const { appId } = await seed(1);
        const id = await appService.buildAndDeploy(appId);
        await settle(appId, () => healthy);
        const [before] = await liveReplicas(appId);
        const app = await appService.getExtendedById(appId);
        expect(await deploymentService.restartApp(app, false)).toBe(id);
        await settle(appId, () => healthy);
        const [after] = await liveReplicas(appId);
        expect(after?.id).not.toBe(before?.id);
        expect(await deployment(id)).toMatchObject({ status: "APPLIED" });
        // The restart serves what the Deployment served: Cloudflare's cache stays.
        expect(await purgedAfter(2)).toEqual([id]);

        await deploymentService.stopApp(app);
        expect(await liveReplicas(appId)).toEqual([]);
    });

    /** Starts the stopped App, the worker's passes running once its rollout opened, and waits for the start. */
    async function start(appId: string) {
        const opened = await db().rollout.count({ where: { appId } });
        const started = deploymentService.startApp(await appService.getExtendedById(appId));
        await vi.waitFor(async () => expect(await db().rollout.count({ where: { appId } })).toBeGreaterThan(opened), {
            timeout: 20_000,
        });
        await settle(appId, () => healthy);
        await started;
    }

    it("stops an App by taking its Replicas out of every entrance's rotation first, then stopping them", async () => {
        const { appId } = await seed(2);
        await appService.buildAndDeploy(appId);
        await settle(appId, () => healthy);
        const states: string[][] = [];
        const order: string[] = [];
        const changed = vi.spyOn(endpointsPort, "changed").mockImplementation(async () => {
            order.push("proxy");
            const rows = await db().replica.findMany({ where: { appId }, select: { desiredState: true } });
            // Each proxy document already marks the App's routes stopped.
            const { desiredState } = await db().app.findUniqueOrThrow({ where: { id: appId } });
            states.push([desiredState, ...rows.map((row) => row.desiredState)]);
            return [];
        });
        const withPlacement = placementService.withPlacement.bind(placementService);
        const placed = vi.spyOn(placementService, "withPlacement").mockImplementation(async (computeId, work) => {
            const result = await withPlacement(computeId, work);
            order.push("committed");
            return result;
        });
        const published = vi.spyOn(liveChanges, "publish").mockImplementation((change) => {
            if (change.topic === "app" && change.id === appId) order.push("live");
        });
        try {
            await deploymentService.stopApp(await appService.getExtendedById(appId));
        } finally {
            changed.mockRestore();
            placed.mockRestore();
            published.mockRestore();
        }
        expect(states).toEqual([
            ["STOPPED", "DRAIN", "DRAIN"],
            ["STOPPED", "STOP", "STOP"],
        ]);
        // The dashboard hears it stopping as soon as it is, not once the entrances applied it.
        const committed = order.indexOf("committed");
        expect(order.slice(committed, committed + 3)).toEqual(["committed", "live", "proxy"]);
        expect(await db().app.findUniqueOrThrow({ where: { id: appId } })).toMatchObject({
            desiredState: "STOPPED",
            liveReplicas: 0,
        });
    });

    it("stops a database at once, without waiting for the entrances", async () => {
        const { appId } = await seed(1);
        await appService.buildAndDeploy(appId);
        await settle(appId, () => healthy);
        await db().app.update({ where: { id: appId }, data: { appType: "REDIS" } });
        const changed = vi.spyOn(endpointsPort, "changed");
        const told = vi.spyOn(endpointsPort, "tell");
        onTestFinished(() => {
            changed.mockRestore();
            told.mockRestore();
        });
        await rolloutService.stopAll(appId);
        expect(await db().replica.findMany({ where: { appId }, select: { desiredState: true } })).toEqual([
            { desiredState: "STOP" },
        ]);
        expect(changed).not.toHaveBeenCalled();
        expect(told).toHaveBeenCalledOnce();
    });

    it("never leaves an App marked stopped while its Replicas serve, nor running once they left, when a Stop fails", async () => {
        const { appId } = await seed(2);
        await appService.buildAndDeploy(appId);
        await settle(appId, () => healthy);
        const state = async () => ({
            app: await db().app.findUniqueOrThrow({
                where: { id: appId },
                select: { desiredState: true, stoppedAt: true },
            }),
            replicas: (await db().replica.findMany({ where: { appId }, select: { desiredState: true } })).map(
                ({ desiredState }) => desiredState,
            ),
        });

        // It fails before its Replicas leave rotation: still running, all of them serving.
        const placement = vi.spyOn(placementService, "withPlacement").mockRejectedValueOnce(new Error("no lock"));
        try {
            await expect(deploymentService.stopApp(await appService.getExtendedById(appId))).rejects.toThrow("no lock");
        } finally {
            placement.mockRestore();
        }
        expect(await state()).toEqual({ app: { desiredState: "RUNNING", stoppedAt: null }, replicas: ["RUN", "RUN"] });

        // It fails once they left: stopped, none serving, and a Stop again finishes it.
        const changed = vi.spyOn(endpointsPort, "changed").mockRejectedValueOnce(new Error("unreachable"));
        try {
            await expect(deploymentService.stopApp(await appService.getExtendedById(appId))).rejects.toThrow(
                "unreachable",
            );
        } finally {
            changed.mockRestore();
        }
        // Stopped since the Stop that took them out, not since its deploy.
        const stopped = { desiredState: "STOPPED", stoppedAt: expect.any(Date) };
        expect(await state()).toEqual({ app: stopped, replicas: ["DRAIN", "DRAIN"] });
        const { app: firstStop } = await state();
        const { createdAt: deployedAt } = await db().appDeployment.findFirstOrThrow({ where: { appId } });
        expect(firstStop.stoppedAt?.getTime()).toBeGreaterThan(deployedAt.getTime());
        await deploymentService.stopApp(await appService.getExtendedById(appId));
        expect(await state()).toEqual({
            app: { ...stopped, stoppedAt: firstStop.stoppedAt },
            replicas: ["STOP", "STOP"],
        });
        expect((await deploymentLiveStatusService.statusOf([appId]))[0]).toMatchObject({
            deploymentStatus: "SHUTDOWN",
            deploymentStartedAt: deployedAt.toISOString(),
            stoppedAt: firstStop.stoppedAt?.toISOString(),
        });
    });

    it("keeps a stopped App stopped through a deploy, and Start runs that Deployment with the App's count", async () => {
        const { appId } = await seed(2);
        const { id: domainId } = await db().appDomain.create({
            data: { appId, hostname: "web.fastploy.test", port: 3000, status: "ACTIVE", lastCheckedAt: new Date() },
        });
        await appService.buildAndDeploy(appId);
        await settle(appId, () => healthy);
        await deploymentService.stopApp(await appService.getExtendedById(appId));
        await agentsApply(fake?.servers ?? [], () => healthy);
        // A stopped App's domain never reads Live, and says Start serves it.
        expect(await db().appDomain.findUniqueOrThrow({ where: { id: domainId } })).toMatchObject({
            status: "APP_STOPPED",
        });
        // Its DNS and certificate are another spec's; here they are in place.
        const lookUp = vi
            .spyOn(appDomainService as unknown as { evaluate: () => Promise<unknown> }, "evaluate")
            .mockImplementation(async function (this: unknown) {
                const ready = await db().replica.count({ where: { appId, desiredState: "RUN", ready: true } });
                return [ready > 0 ? "ACTIVE" : "WAITING_FOR_DEPLOYMENT", null];
            });
        onTestFinished(() => lookUp.mockRestore());

        setFakeRegistry(registry(v2));
        const next = await appService.buildAndDeploy(appId);
        await settle(appId, () => healthy);
        expect(await deployment(next)).toMatchObject({ status: "APPLIED" });
        expect(await liveReplicas(appId)).toEqual([]);

        await start(appId);
        const running = await liveReplicas(appId);
        expect(running).toHaveLength(2);
        expect(running.every(({ deploymentId }) => deploymentId === next)).toBe(true);
        expect(await serving(appId)).toBe(2);
        // And Live again once it runs.
        await vi.waitFor(async () =>
            expect(await db().appDomain.findUniqueOrThrow({ where: { id: domainId } })).toMatchObject({
                status: "ACTIVE",
            }),
        );
    });

    it("checks a started App stays up before it reads Running, says so, and puts its domains live as that ends", async () => {
        const { appId } = await seed(2);
        await appService.buildAndDeploy(appId);
        await settle(appId, () => healthy);
        await deploymentService.stopApp(await appService.getExtendedById(appId));
        await agentsApply(fake?.servers ?? [], () => healthy);
        const { id: domainId } = await db().appDomain.create({
            data: { appId, hostname: "web.fastploy.test", port: 3000, status: "APP_STOPPED" },
        });
        // DNS reaches the Compute and HTTPS is ready: what the domain reads is the App's own doing.
        type Serving = { servingStatus: (appDomain: unknown, addresses: string[], dns: unknown) => Promise<unknown> };
        const lookUp = vi
            .spyOn(appDomainService as unknown as { evaluate: (appDomain: unknown) => Promise<unknown> }, "evaluate")
            .mockImplementation((appDomain) =>
                (appDomainService as unknown as Serving).servingStatus(appDomain, [], { state: "DIRECT", found: [] }),
            );
        onTestFinished(() => lookUp.mockRestore());
        const domainStatus = async () => (await db().appDomain.findUniqueOrThrow({ where: { id: domainId } })).status;

        const opened = await db().rollout.count({ where: { appId } });
        const started = deploymentService.startApp(await appService.getExtendedById(appId));
        await vi.waitFor(async () => expect(await db().rollout.count({ where: { appId } })).toBeGreaterThan(opened), {
            timeout: 20_000,
        });
        // Its domains say it is starting at once, and the minute's check keeps them so.
        await vi.waitFor(async () => expect(await domainStatus()).toBe("STARTING"));
        await appDomainService.sync(domainId);
        expect(await domainStatus()).toBe("STARTING");
        // The Start runs it again: the time it was stopped goes.
        expect(await db().app.findUniqueOrThrow({ where: { id: appId } })).toMatchObject({ stoppedAt: null });
        // Its Deploying clock counts from the Start, not from the deploy.
        const startRollout = await db().rollout.findFirstOrThrow({ where: { appId }, orderBy: { startedAt: "desc" } });
        const { createdAt: deployedAt } = await db().appDeployment.findFirstOrThrow({ where: { appId } });
        expect((await deploymentLiveStatusService.statusOf([appId]))[0]).toMatchObject({
            deploymentStatus: "DEPLOYING",
            deploymentStartedAt: startRollout.startedAt.toISOString(),
        });
        expect(startRollout.startedAt.getTime()).toBeGreaterThan(deployedAt.getTime());

        // Hold the reported age at nine seconds while the database catches up. Keep the worker's real
        // timer so the pass below must still wake at the end of the ten-second confirmation window.
        const confirmingAt = Date.now();
        vi.useFakeTimers({ toFake: ["Date"], now: confirmingAt });
        onTestFinished(() => {
            vi.useRealTimers();
        });
        const readySince = new Date(confirmingAt - 9_000).toISOString();
        const justReady: Behaviour = () => ({ phase: "RUNNING", ready: true, startedAt: MINUTE_AGO(), readySince });
        for (let round = 0; round < 10 && (await serving(appId)) < 2; round++) {
            await rolloutService.follow(appId);
            await agentsApply(fake?.servers ?? [], () => justReady);
        }
        vi.mocked(rolloutSignal.publish).mockClear();
        await rolloutService.follow(appId);
        // Not accepted yet, and it says what it waits for; the domain reads Starting, never "Deploy to go live".
        expect((await deploymentLiveStatusService.statusOf([appId]))[0]).toMatchObject({
            readyReplicas: 2,
            replicas: 2,
            deploymentStatus: "DEPLOYING",
            confirming: true,
        });
        await appDomainService.sync(domainId);
        expect(await domainStatus()).toBe("STARTING");

        // The pass is asked for as the window ends, not at the next tick.
        await vi.waitFor(
            () =>
                expect(rolloutSignal.publish).toHaveBeenCalledWith({ appId, deploymentId: startRollout.deploymentId }),
            { timeout: 5_000 },
        );
        vi.useRealTimers();
        await rolloutService.follow(appId);
        expect((await deploymentLiveStatusService.statusOf([appId]))[0]).toMatchObject({
            deploymentStatus: "DEPLOYED",
            confirming: false,
        });
        await vi.waitFor(async () =>
            expect(await db().appDomain.findUniqueOrThrow({ where: { id: domainId } })).toMatchObject({
                status: "ACTIVE",
            }),
        );
        await started;
    });

    it("puts a started App's domain live once its Start is accepted, though that rollout has not finished", async () => {
        const { appId } = await seed(2);
        await appService.buildAndDeploy(appId);
        await settle(appId, () => healthy);
        await deploymentService.stopApp(await appService.getExtendedById(appId));
        await agentsApply(fake?.servers ?? [], () => healthy);
        const { id: domainId } = await db().appDomain.create({
            data: { appId, hostname: "web.fastploy.test", port: 3000, status: "APP_STOPPED" },
        });
        type Serving = { servingStatus: (appDomain: unknown, addresses: string[], dns: unknown) => Promise<unknown> };
        const lookUp = vi
            .spyOn(appDomainService as unknown as { evaluate: (appDomain: unknown) => Promise<unknown> }, "evaluate")
            .mockImplementation((appDomain) =>
                (appDomainService as unknown as Serving).servingStatus(appDomain, [], { state: "DIRECT", found: [] }),
            );
        onTestFinished(() => lookUp.mockRestore());
        const domainStatus = async () => (await db().appDomain.findUniqueOrThrow({ where: { id: domainId } })).status;

        const opened = await db().rollout.count({ where: { appId } });
        const started = deploymentService.startApp(await appService.getExtendedById(appId));
        await vi.waitFor(async () => expect(await db().rollout.count({ where: { appId } })).toBeGreaterThan(opened), {
            timeout: 20_000,
        });
        const readySince = new Date(Date.now() - 2_000).toISOString();
        const justReady: Behaviour = () => ({ phase: "RUNNING", ready: true, startedAt: MINUTE_AGO(), readySince });
        for (let round = 0; round < 10 && (await serving(appId)) < 2; round++) {
            await rolloutService.follow(appId);
            await agentsApply(fake?.servers ?? [], () => justReady);
        }
        await appDomainService.sync(domainId);
        expect(await domainStatus()).toBe("STARTING");

        // Accepted in one pass and finished in a later one, as when a deploy lands during the Start.
        await db().rollout.updateMany({ where: { appId, endedAt: null }, data: { acceptedAt: new Date() } });
        await appDomainService.sync(domainId);
        expect(await domainStatus()).toBe("ACTIVE");
        await settle(appId, () => healthy);
        await started;
    });

    it("puts a failed Start's domains back to what fits at once, not Starting", async () => {
        const { appId } = await seed(1);
        await appService.buildAndDeploy(appId);
        await settle(appId, () => healthy);
        await deploymentService.stopApp(await appService.getExtendedById(appId));
        await agentsApply(fake?.servers ?? [], () => healthy);
        const { id: domainId } = await db().appDomain.create({
            data: { appId, hostname: "web.fastploy.test", port: 3000, status: "APP_STOPPED" },
        });
        type Serving = { servingStatus: (appDomain: unknown, addresses: string[], dns: unknown) => Promise<unknown> };
        const lookUp = vi
            .spyOn(appDomainService as unknown as { evaluate: (appDomain: unknown) => Promise<unknown> }, "evaluate")
            .mockImplementation((appDomain) =>
                (appDomainService as unknown as Serving).servingStatus(appDomain, [], { state: "DIRECT", found: [] }),
            );
        onTestFinished(() => lookUp.mockRestore());
        const domainStatus = async () => (await db().appDomain.findUniqueOrThrow({ where: { id: domainId } })).status;

        const opened = await db().rollout.count({ where: { appId } });
        const failed = deploymentService.startApp(await appService.getExtendedById(appId)).then(
            () => undefined,
            (error: unknown) => error,
        );
        await vi.waitFor(async () => expect(await db().rollout.count({ where: { appId } })).toBeGreaterThan(opened), {
            timeout: 20_000,
        });
        await vi.waitFor(async () => expect(await domainStatus()).toBe("STARTING"));
        await settle(appId, () => crashing);
        expect(String(await failed)).toContain("keeps restarting");

        // The App runs nothing yet stays started: it waits for a deploy, as any such App does.
        expect(await domainStatus()).toBe("WAITING_FOR_DEPLOYMENT");
    });

    it("starts an autoscaled App at its minimum, and a restart keeps the count it runs", async () => {
        const { appId } = await seed(1);
        await appService.save({
            id: appId,
            autoscalingEnabled: true,
            autoscalingMinReplicas: 2,
            autoscalingMaxReplicas: 4,
            cpuReservation: 100,
        });
        await appService.buildAndDeploy(appId);
        await settle(appId, () => healthy);
        expect(await liveReplicas(appId)).toHaveLength(2);
        // The autoscaler moved it.
        await db().app.update({ where: { id: appId }, data: { liveReplicas: 3 } });
        await deploymentService.restartApp(await appService.getExtendedById(appId), false);
        await settle(appId, () => healthy);
        expect(await liveReplicas(appId)).toHaveLength(3);

        await deploymentService.stopApp(await appService.getExtendedById(appId));
        await agentsApply(fake?.servers ?? [], () => healthy);
        await start(appId);
        expect(await liveReplicas(appId)).toHaveLength(2);
        expect(await db().app.findUniqueOrThrow({ where: { id: appId } })).toMatchObject({ liveReplicas: 2 });
    });

    it("fails a deploy at its image check when the registry does not answer", async () => {
        const { appId } = await seed(1);
        await appService.save({ id: appId, containerImageSource: "registry.example.com/acme/web:latest" });
        await expect(appService.buildAndDeploy(appId)).rejects.toThrow(DeploymentFailedException);
        const [failed] = await db().appDeployment.findMany({ where: { appId } });
        expect(failed).toMatchObject({ status: "ERROR", failedStage: "IMAGE" });
        // These Servers cannot check an image (no runtime streams), so nothing reads its digest.
        expect(failed?.errorMessage).toContain("no Server of the Compute that runs Apps is connected to check it");
        expect(await db().rollout.count({ where: { appId } })).toBe(0);
    });
    it("starts no Replica on a Server a drain closed to Apps", async () => {
        const { appId, servers } = await seed(2);
        const closed = await db().computeNode.findUniqueOrThrow({ where: { id: servers[0]?.id ?? "" } });
        await computeServerService.setNodeStatus(closed.computeId, closed.name, false);
        const id = await appService.buildAndDeploy(appId);
        await settle(appId, () => healthy);
        expect(await deployment(id)).toMatchObject({ status: "APPLIED" });
        const running = await liveReplicas(appId);
        expect(running).toHaveLength(2);
        expect(running.every(({ serverId }) => serverId !== closed.id)).toBe(true);
    });
    it("fails a rollout whose Replica fits on no Server with which Server lacks what, not a readiness timeout", async () => {
        const { appId, servers } = await seed(1);
        const id = await appService.buildAndDeploy(appId);
        // The Servers shrink after the deploy checked its room: its Replica waits for room until the deadline.
        await db().computeNode.updateMany({
            where: { computeId: fake?.computeId },
            data: { memoryBytes: BigInt(32 * 1024 ** 2) },
        });
        await rolloutService.follow(appId);
        expect(await db().replica.count({ where: { appId } })).toBe(0);
        await db().rollout.updateMany({ where: { appId }, data: { startedAt: new Date(Date.now() - 3_600_000) } });

        await settle(appId, () => healthy);

        const names = (await db().computeNode.findMany({ where: { id: { in: servers.map(({ id }) => id) } } }))
            .map(({ name }) => name)
            .toSorted();
        expect(await deployment(id)).toMatchObject({
            status: "ERROR",
            failedStage: "ROLLOUT",
            errorMessage: `No Server can take a new Replica of this App: Servers ${names[0]} and ${names[1]} have less memory than the App asks for (the App asks for 64 MB). Lower the App's memory in its Scale settings, or add a larger Server. The new Replicas did not become ready within 5 minutes.`,
        });
    });

    it("decides nothing until the deploy's request is DEPLOYING", async () => {
        const { appId } = await seed(1);
        const id = await appService.buildAndDeploy(appId);
        await db().appDeployment.update({ where: { id }, data: { status: "PENDING" } });
        await rolloutService.follow(appId);
        expect(await db().replica.count({ where: { appId } })).toBe(0);
        expect(await db().rollout.count({ where: { appId, endedAt: null } })).toBe(1);
        await db().appDeployment.update({ where: { id }, data: { status: "DEPLOYING" } });
        await rolloutService.follow(appId);
        expect(await db().replica.count({ where: { appId, deploymentId: id } })).toBe(1);
    });

    /** Every address the latest network document of each Server balances a private address over. */
    const balancedTo = (servers: FakeServer[]) =>
        new Set(
            servers.flatMap((server) =>
                netConfigZodModel
                    .parse(server.latest("net.config")?.payload ?? { addresses: [] })
                    .addresses.flatMap(({ endpoints }) => endpoints),
            ),
        );

    it("takes a restarting Server's Replicas out of every endpoint first, so a two-Replica App keeps one serving", async () => {
        const { appId, servers } = await seed(2, ["workloads", "net"]);
        await appService.buildAndDeploy(appId);
        await settle(appId, () => healthy);
        const [first, second] = servers;
        const restarting = await db().computeNode.findUniqueOrThrow({ where: { id: first?.id ?? "" } });
        const replicas = await liveReplicas(appId);
        const there = replicas.find(({ serverId }) => serverId === restarting.id)?.address;
        const elsewhere = replicas.find(({ serverId }) => serverId === second?.id)?.address;
        expect(balancedTo(servers)).toEqual(new Set([there, elsewhere]));

        const ack = entrances(servers);
        try {
            await computeServerService.withdrawEndpoints(restarting.computeId, restarting.name);
            // Every entrance applied the documents without the restarting Server's Replica before the call returned.
            expect(balancedTo(servers)).toEqual(new Set([elsewhere]));
            expect(await serving(appId)).toBe(2);
            expect(await db().computeNode.findUniqueOrThrow({ where: { id: restarting.id } })).toMatchObject({
                schedulable: false,
                endpointsWithdrawnAt: expect.any(Date),
            });

            await computeServerService.restoreEndpoints(restarting.computeId, restarting.name);
            expect(balancedTo(servers)).toEqual(new Set([there, elsewhere]));
            expect(await db().computeNode.findUniqueOrThrow({ where: { id: restarting.id } })).toMatchObject({
                schedulable: true,
                endpointsWithdrawnAt: null,
            });
        } finally {
            await ack.stop();
        }
    });

    /**
     * Runs the worker's ticks, the Agents applying each and `drain` passing drain times, until `done`; answers the
     * fewest Replicas serving meanwhile.
     */
    async function tickUntil(appId: string, done: () => Promise<boolean>, drain: () => Promise<unknown> = drainPasses) {
        let least = Number.POSITIVE_INFINITY;
        for (let round = 0; round < 20; round++) {
            await runtimeReconcilerService.tick();
            least = Math.min(least, await serving(appId));
            await agentsApply(fake?.servers ?? [], () => healthy);
            least = Math.min(least, await serving(appId));
            await drain();
            if (await done()) return least;
        }
        throw new Error("The Replicas did not move within 20 ticks.");
    }

    it("moves a Server's Replicas off once it loses the Apps role, each starting elsewhere before it stops", async () => {
        const { appId, servers } = await seed(2);
        await appService.buildAndDeploy(appId);
        await settle(appId, () => healthy);
        const leaving = await db().computeNode.findUniqueOrThrow({ where: { id: servers[0]?.id ?? "" } });

        await computeServerService.setServerRoles(leaving.computeId, leaving.name, ["ingress"]);

        const least = await tickUntil(appId, async () => {
            const live = await liveReplicas(appId);
            return live.length === 2 && live.every(({ serverId }) => serverId === servers[1]?.id);
        });
        expect(least).toBe(2);
        // The old Replicas are stopped there.
        const left = await db().replica.findMany({ where: { serverId: leaving.id } });
        expect(left.map(({ desiredState }) => desiredState)).toEqual(left.map(() => "STOP"));
    });

    it("stops a moved Replica once its drain time passes, though its replacement was moved off in turn", async () => {
        const { appId } = await seed(1, ["workloads"], 3);
        await appService.buildAndDeploy(appId);
        await settle(appId, () => healthy);
        const [first] = await liveReplicas(appId);
        const state = async (id: string) => (await db().replica.findUniqueOrThrow({ where: { id } })).desiredState;
        const loseApps = async (serverId: string) => {
            const server = await db().computeNode.findUniqueOrThrow({ where: { id: serverId } });
            await computeServerService.setServerRoles(server.computeId, server.name, ["ingress"]);
        };
        // Its drain time runs, but does not pass while its replacement is moved off in turn.
        const holdFirst = () =>
            db().replica.updateMany({
                where: { id: first?.id, drainingAt: { not: null } },
                data: { drainingAt: new Date() },
            });

        await loseApps(first?.serverId ?? "");
        await tickUntil(appId, async () => (await state(first?.id ?? "")) === "DRAIN", holdFirst);
        const second = await db().replica.findFirstOrThrow({ where: { appId, replacesId: first?.id } });
        await loseApps(second.serverId);
        await tickUntil(
            appId,
            async () => (await state(second.id)) === "STOP",
            async () => {
                await db().replica.updateMany({
                    where: { id: second.id, desiredState: "DRAIN" },
                    data: { drainingAt: new Date(Date.now() - 60_000) },
                });
                await holdFirst();
            },
        );

        await tickUntil(appId, async () => (await state(first?.id ?? "")) === "STOP");
        const live = await liveReplicas(appId);
        expect(live.map(({ serverId }) => serverId)).not.toContain(first?.serverId);
        expect(live.map(({ serverId }) => serverId)).not.toContain(second.serverId);
        expect(live).toHaveLength(1);
    });

    it("moves an App keeping the client's address off a Server that lost the Web traffic role, and no other", async () => {
        const { appId, servers } = await seed(2);
        const web = await db().app.findUniqueOrThrow({ where: { id: appId } });
        const other = (
            await appService.save({
                name: "api",
                projectId: web.projectId,
                environmentId: web.environmentId,
                sourceType: "CONTAINER",
                containerImageSource: "ghcr.io/acme/web:latest",
                replicas: 2,
            })
        ).id;
        await appService.savePublicPort({ appId, port: 3000, protocol: "UDP", keepClientAddress: true });
        await appService.buildAndDeploy(appId);
        await settle(appId, () => healthy);
        await appService.buildAndDeploy(other);
        await settle(other, () => healthy);
        // Both Servers take web traffic: one Replica on each.
        expect(new Set((await liveReplicas(appId)).map(({ serverId }) => serverId)).size).toBe(2);
        const leaving = await db().computeNode.findUniqueOrThrow({ where: { id: servers[0]?.id ?? "" } });

        await computeServerService.setServerRoles(leaving.computeId, leaving.name, ["general"]);

        const least = await tickUntil(appId, async () => {
            const live = await liveReplicas(appId);
            return live.length === 2 && live.every(({ serverId }) => serverId === servers[1]?.id);
        });
        expect(least).toBe(2);
        // An App without such a port keeps running on the Server, which still runs Apps.
        expect((await liveReplicas(other)).some(({ serverId }) => serverId === leaving.id)).toBe(true);
    });

    /**
     * The failure detector as a worker that has watched the Servers for ten minutes, their sessions open
     * as long: neither its start nor the gateway's holds it.
     */
    async function detector() {
        const tenMinutesAgo = new Date(Date.now() - 600_000);
        await db().agentSession.updateMany({ data: { connectedAt: tenMinutesAgo } });
        return new ServerHealthService(tenMinutesAgo);
    }

    /** The Server's Agent went quiet `ms` ago: its session closed and its last heartbeat came then. */
    async function silence(server: FakeServer | undefined, ms: number) {
        const at = new Date(Date.now() - ms);
        await db().agentSession.updateMany({
            where: { serverId: server?.id ?? "", closedAt: null },
            data: { closedAt: at, closeReason: "lost" },
        });
        await db().serverEventCursor.update({ where: { serverId: server?.id ?? "" }, data: { heartbeatAt: at } });
    }

    const lostAt = async (server: FakeServer | undefined) =>
        (await db().computeNode.findUniqueOrThrow({ where: { id: server?.id ?? "" } })).lostAt;
    const runningOn = async (appId: string) => (await liveReplicas(appId)).map(({ serverId }) => serverId);

    /** A two-Replica App running on both Servers, one of them about to be lost. */
    async function spread(capabilities: AgentCapability[] = ["workloads"]) {
        const { appId, servers } = await seed(2, capabilities);
        await appService.buildAndDeploy(appId);
        await settle(appId, () => healthy);
        const [lost, other] = servers;
        if (!lost || !other) throw new Error("Two Servers expected.");
        return { appId, servers, lost, other };
    }

    it("replaces a lost Server's Replicas on another Server and takes them out of every endpoint at once", async () => {
        const { appId, lost, other } = await spread(["workloads", "net"]);
        const gone = (await liveReplicas(appId)).find(({ serverId }) => serverId === lost.id);
        const health = await detector();
        await silence(lost, 50_000);

        const ack = entrances([other]);
        try {
            await health.tick();
            expect(await lostAt(lost)).toEqual(expect.any(Date));
            // The replacement runs the same Deployment on the other Server; the lost Replica stopped there.
            expect(await runningOn(appId)).toEqual([other.id, other.id]);
            expect(await replicaOf(gone?.id ?? "")).toMatchObject({
                desiredState: "STOP",
                phase: "LOST",
                ready: false,
            });
            // The entrance that is left no longer balances over the lost Replica.
            expect(balancedTo([other]).has(gone?.address ?? "")).toBe(false);
        } finally {
            await ack.stop();
        }
        await agentsApply([other], () => healthy);
        expect(await serving(appId)).toBe(2);
        const events = await db().appEvent.findMany({ where: { appId, reason: "SERVER_LOST" } });
        expect(events.map(({ message }) => message)).toEqual([
            expect.stringMatching(/^fake-server-1 stopped responding, so Replica \S+ starts on fake-server-2/),
        ]);

        // A second pass moves nothing more.
        await health.tick();
        expect(await liveReplicas(appId)).toHaveLength(2);
    });

    it("judges no Server of a Compute held after a restore of the control plane", async () => {
        const { appId, lost } = await spread();
        const before = await liveReplicas(appId);
        const health = await detector();
        await silence(lost, 50_000);
        await db().compute.updateMany({ data: { restoreHeldSince: new Date() } });

        await health.tick();
        expect(await lostAt(lost)).toBeNull();
        expect(await liveReplicas(appId)).toEqual(before);
    });

    it("moves nothing for a blip shorter than 45 seconds", async () => {
        const { appId, lost } = await spread();
        const before = await liveReplicas(appId);
        const health = await detector();
        await silence(lost, 40_000);

        await health.tick();
        expect(await lostAt(lost)).toBeNull();
        expect(await liveReplicas(appId)).toEqual(before);
    });

    it("moves nothing while a peer still reaches the quiet Server: only the control plane lost it", async () => {
        const { appId, lost, other } = await spread();
        const before = await liveReplicas(appId);
        const health = await detector();
        await silence(lost, 50_000);
        await db().serverLease.update({
            where: { serverId: other.id },
            data: { contacts: [{ server: lost.id, at: new Date(Date.now() - 5_000).toISOString() }] },
        });

        await health.tick();
        expect(await lostAt(lost)).toBeNull();
        expect(await liveReplicas(appId)).toEqual(before);
    });

    it("moves nothing within a minute of a gateway restart, nor when most of a Compute goes quiet at once", async () => {
        const { appId, servers, lost, other } = await spread();
        const before = await liveReplicas(appId);
        let health = await detector();
        await silence(lost, 50_000);
        // The other Server's session is the first of a gateway that started 20 s ago.
        await db().agentSession.updateMany({
            where: { serverId: other.id, closedAt: null },
            data: { connectedAt: new Date(Date.now() - 20_000) },
        });
        await health.tick();
        expect(await lostAt(lost)).toBeNull();

        // Both Servers quiet within 10 s of each other: more than half of the Compute, as when the control plane is cut.
        health = await detector();
        await silence(other, 48_000);
        await health.tick();
        for (const server of servers) expect(await lostAt(server)).toBeNull();
        expect(await liveReplicas(appId)).toEqual(before);
    });

    it("takes a lost Server back once it applied the document without its old Replicas, running none twice", async () => {
        const { appId, lost, other } = await spread();
        const health = await detector();
        await silence(lost, 50_000);
        await health.tick();
        await agentsApply([other], () => healthy);
        const declared = await lostAt(lost);
        expect(declared).toEqual(expect.any(Date));

        // The Server is back: connected, but still running what it ran before.
        await openTestSession(lost.id, lost.identity, fake?.gatewayUrl ?? "", ["workloads"]);
        await lost.report(lost.journal.heartbeat());
        await health.tick();
        expect(await lostAt(lost)).toEqual(declared);

        // It applies its current document, which stops the Replica replaced elsewhere.
        await agentsApply([lost, other], () => healthy);
        await health.tick();
        expect(await lostAt(lost)).toBeNull();
        expect(await runningOn(appId)).toEqual([other.id, other.id]);
        const { replicas } = workloadsDesiredZodModel.parse(lost.latest("workloads.desired")?.payload);
        expect(replicas.filter(({ state }) => state !== "STOP")).toEqual([]);
        expect([...lost.journal.containers.values()].filter(({ phase }) => phase !== "STOPPED")).toEqual([]);
        expect(await serving(appId)).toBe(2);
    });

    it("alerts on an App that keeps its data on a lost Server Fastploy does not restart, until it is back", async () => {
        const { appId, lost, other } = await spread();
        await db().appVolume.create({
            data: { appId, containerMountPath: "/data", size: 100, serverId: lost.id, state: "READY" },
        });
        const { computeId } = await db().computeNode.findUniqueOrThrow({ where: { id: lost.id } });
        const restart = await db().systemUpdateRun.create({
            data: {
                computeId,
                trigger: "WINDOW",
                steps: { create: { nodeId: lost.id, position: 0, action: "RESTART", state: "RESTARTING" } },
            },
        });
        const health = await detector();
        await silence(lost, 50_000);
        const open = () => db().alert.findMany({ where: { kind: "STUCK_ON_LOST_SERVER", resolvedAt: null } });

        // Fastploy restarts it, so it comes back by itself, unless it takes longer than a restart does.
        await health.tick();
        expect(await lostAt(lost)).toEqual(expect.any(Date));
        expect(await open()).toEqual([]);
        await db().systemUpdateStep.updateMany({
            where: { runId: restart.id },
            data: { phaseStartedAt: new Date(Date.now() - 11 * 60_000) },
        });

        await health.tick();
        // Its Replica stays on the Server that holds its data.
        expect(await runningOn(appId)).toContain(lost.id);
        expect(await open()).toEqual([
            expect.objectContaining({ appId, detail: expect.stringContaining("keeps its data on fake-server-1") }),
        ]);

        await openTestSession(lost.id, lost.identity, fake?.gatewayUrl ?? "", ["workloads"]);
        await agentsApply([lost, other], () => healthy);
        await health.tick();
        expect(await lostAt(lost)).toBeNull();
        expect(await open()).toEqual([]);
    });

    /**
     * Drains: what every entrance routes the App to, as the network document it last applied lists it, is
     * never nothing, and never a Replica that is not running and ready, nor one told to stop, which its Agent may stop
     * at once. Checked before each entrance applies a document and after every step of the worker and the Agents.
     */
    async function everyEntranceRoutesToAReadyReplica(servers: FakeServer[]) {
        const ready = await db().replica.findMany({
            where: { ready: true, phase: "RUNNING", desiredState: { not: "STOP" }, address: { not: null } },
            select: { address: true },
        });
        const addresses = new Set(ready.map(({ address }) => address));
        return servers.every((server) => {
            const routes = [...balancedTo([server])];
            return routes.length > 0 && routes.every((address) => addresses.has(address));
        });
    }

    /** The drain time passes for every Replica whose drain time started: every entrance left it out. */
    const drainTimePasses = () =>
        db().replica.updateMany({
            where: { desiredState: "DRAIN", drainingAt: { not: null } },
            data: { drainingAt: new Date(Date.now() - 60_000) },
        });

    /**
     * Runs `pass` (a System update's or a removal's), the worker's tick and the Agents in turn until `done`, the
     * entrances applying their documents throughout; answers whether every entrance routed to a ready Replica after
     * every step.
     */
    async function drainUntil(servers: FakeServer[], pass: () => Promise<unknown>, done: () => Promise<boolean>) {
        let gapless = true;
        const check = async () => {
            gapless = (await everyEntranceRoutesToAReadyReplica(servers)) && gapless;
        };
        const ack = entrances(servers, check);
        try {
            await endpointsPort.changed(fake?.computeId ?? "");
            await check();
            for (let round = 0; round < 25; round++) {
                for (const step of [
                    pass,
                    () => runtimeReconcilerService.tick(),
                    () => agentsApply(servers, () => healthy),
                    drainTimePasses,
                ]) {
                    await step();
                    await check();
                }
                if (await done()) return gapless;
            }
        } finally {
            await ack.stop();
        }
        throw new Error("The drain did not end within 25 rounds.");
    }

    it("drains a Server before its System update restart: a two-Replica App never stops serving anywhere", async () => {
        const { appId, servers } = await seed(2, ["workloads", "net", "reboot"]);
        await appService.buildAndDeploy(appId);
        await settle(appId, () => healthy);
        const [restarting, other] = servers;
        if (!restarting || !other) throw new Error("Two Servers expected.");
        await db().computeNode.updateMany({ where: { computeId: fake?.computeId }, data: { lastSeenAt: new Date() } });
        await systemUpdateService.start(fake?.computeId ?? "", "RESTART", restarting.id, "owner@example.com");
        const step = () => db().systemUpdateStep.findFirstOrThrow({ where: { nodeId: restarting.id } });

        const gapless = await drainUntil(
            servers,
            async () => {
                await db().computeNode.updateMany({ data: { lastSeenAt: new Date() } });
                await systemUpdateService.advanceRuns();
            },
            async () => (await step()).state === "RUNNING",
        );

        expect(gapless).toBe(true);
        // Both Replicas run on the other Server now; the restart is offered only once nothing of the App was left.
        expect(await runningOn(appId)).toEqual([other.id, other.id]);
        expect(await systemUpdateService.operationFor(restarting.id)).toMatchObject({ action: "RESTART" });
        expect(await step()).toMatchObject({ drained: true });
        expect(await db().computeNode.findUniqueOrThrow({ where: { id: restarting.id } })).toMatchObject({
            schedulable: false,
            drainingSince: expect.any(Date),
            drainWaitingFor: null,
        });
    });

    it("drains a Server being removed: a one-Replica App starts elsewhere before it stops, then the uninstall", async () => {
        const { appId, servers } = await seed(1, ["workloads", "net"]);
        await appService.buildAndDeploy(appId);
        await settle(appId, () => healthy);
        const [first] = await liveReplicas(appId);
        const removed = await db().computeNode.findUniqueOrThrow({ where: { id: first?.serverId ?? "" } });
        const other = servers.find(({ id }) => id !== removed.id);
        const { organizationId } = await db().compute.findUniqueOrThrow({ where: { id: removed.computeId } });
        await computeDecommissionService.requestNode(organizationId, removed.computeId, removed.name, false);
        const task = () => db().computeNodeCleanupTask.findUniqueOrThrow({ where: { nodeId: removed.id } });
        expect(await task()).toMatchObject({ mode: "DRAIN", status: "PENDING" });

        const gapless = await drainUntil(
            servers,
            () => computeDecommissionService.advanceDrains(),
            async () => (await task()).mode === "UNINSTALL",
        );

        expect(gapless).toBe(true);
        expect(await runningOn(appId)).toEqual([other?.id]);
        // The old Replica stopped only once its replacement was available and every entrance left it out.
        expect(await replicaOf(first?.id ?? "")).toMatchObject({ desiredState: "STOP" });
        expect((await task()).mode).toBe("UNINSTALL");
    });

    it("stops a drain that cannot finish, saying why, and the Server keeps serving its App", async () => {
        const { appId, servers } = await seed(1, ["workloads", "net"]);
        await db().app.update({ where: { id: appId }, data: { memoryReservation: 3 * 1024 } });
        await appService.buildAndDeploy(appId);
        await settle(appId, () => healthy);
        const [first] = await liveReplicas(appId);
        const kept = await db().computeNode.findUniqueOrThrow({ where: { id: first?.serverId ?? "" } });
        // The other Server has no room for it.
        await db().computeNode.updateMany({
            where: { computeId: kept.computeId, id: { not: kept.id } },
            data: { memoryBytes: BigInt(2 * 1024 ** 3) },
        });
        const { organizationId } = await db().compute.findUniqueOrThrow({ where: { id: kept.computeId } });
        await computeDecommissionService.requestNode(organizationId, kept.computeId, kept.name, false);
        await computeDecommissionService.advanceDrains();
        expect((await db().computeNode.findUniqueOrThrow({ where: { id: kept.id } })).drainWaitingFor).toMatch(
            /^web cannot move to another Server: /,
        );

        // Ten minutes on, the drain stops and says why; the Server is an active Server serving its App again.
        await db().computeNode.update({
            where: { id: kept.id },
            data: { drainingSince: new Date(Date.now() - 11 * 60_000) },
        });
        await computeDecommissionService.advanceDrains();
        const after = await db().computeNode.findUniqueOrThrow({ where: { id: kept.id } });
        expect(after).toMatchObject({
            status: "ACTIVE",
            schedulable: true,
            drainingSince: null,
            lastError: expect.stringMatching(/^web could not move to another Server\. \S/),
        });
        expect(await db().computeNodeCleanupTask.count({ where: { nodeId: kept.id } })).toBe(0);
        expect(await runningOn(appId)).toEqual([kept.id]);
        expect(await serving(appId)).toBe(1);
        const ack = entrances(servers);
        try {
            await endpointsPort.changed(kept.computeId);
            expect(await everyEntranceRoutesToAReadyReplica(servers)).toBe(true);
        } finally {
            await ack.stop();
        }
    });

    it("keeps a drain going while its App's image still arrives on the other Server, however slowly", async () => {
        const { appId } = await seed(1, ["workloads", "net"]);
        await appService.buildAndDeploy(appId);
        await settle(appId, () => healthy);
        const [first] = await liveReplicas(appId);
        const leaving = await db().computeNode.findUniqueOrThrow({ where: { id: first?.serverId ?? "" } });
        const { organizationId } = await db().compute.findUniqueOrThrow({ where: { id: leaving.computeId } });
        await computeDecommissionService.requestNode(organizationId, leaving.computeId, leaving.name, false);
        await computeDecommissionService.advanceDrains();
        const ago = (minutes: number) => new Date(Date.now() - minutes * 60_000);
        await db().computeNode.update({ where: { id: leaving.id }, data: { drainingSince: ago(90) } });
        const replacement = await db().replica.findFirstOrThrow({ where: { replacesId: first?.id ?? "" } });
        await db().replica.update({
            where: { id: replacement.id },
            data: { phase: "PULLING", ready: false, startedAt: null, message: null, createdAt: ago(90) },
        });
        const heard = (heartbeatAt: Date) =>
            db().serverEventCursor.upsert({
                where: { serverId: replacement.serverId },
                create: {
                    serverId: replacement.serverId,
                    epoch: crypto.randomUUID(),
                    sequence: BigInt(1),
                    heartbeatAt,
                    runtimeHealthy: true,
                },
                update: { heartbeatAt, runtimeHealthy: true },
            });
        const node = () => db().computeNode.findUniqueOrThrow({ where: { id: leaving.id } });

        await heard(ago(0));
        await computeDecommissionService.advanceDrains();
        expect(await node()).toMatchObject({
            status: "DECOMMISSIONING",
            drainWaitingFor: "Starting web on other Servers before it stops here.",
        });

        await heard(ago(11));
        await computeDecommissionService.advanceDrains();
        expect(await node()).toMatchObject({
            status: "ACTIVE",
            lastError: "web did not become available on another Server within 10 minutes, so it keeps running here.",
        });
    });

    /**
     * Each Server's Agent reports `cores()` of CPU for every container its document runs, its counters growing by 15
     * seconds of that load at each read, as the stats stream of an Agent read every 15 seconds would.
     */
    function cpuLoad(servers: FakeServer[], cores: () => number) {
        const start = Date.now();
        const iso = (at: number) => new Date(at).toISOString();
        for (const server of servers) {
            let seconds = 0;
            const used = new Map<string, number>();
            server.streams.stats = (): AgentRuntimeStats => {
                seconds += 15;
                const document = server.latest("workloads.desired");
                const running = document
                    ? workloadsDesiredZodModel.parse(document.payload).replicas.filter(({ state }) => state !== "STOP")
                    : [];
                return {
                    at: iso(start + seconds * 1000),
                    server: {
                        bootedAt: iso(start - 86_400_000),
                        cpuUsageMicros: seconds * 1e6,
                        memoryBytes: 1024 ** 3,
                        networkRxBytes: 0,
                        networkTxBytes: 0,
                        diskUsedBytes: 0,
                        diskCapacityBytes: 10 * 1024 ** 3,
                    },
                    containers: running.map(({ id }) => {
                        used.set(id, (used.get(id) ?? 0) + cores() * 15e6);
                        return {
                            id,
                            startedAt: iso(start - 3_600_000),
                            cpuUsageMicros: used.get(id) ?? 0,
                            memoryBytes: 64 * 1024 ** 2,
                            memoryLimitBytes: null,
                            pids: 3,
                            ioReadBytes: 0,
                            ioWriteBytes: 0,
                            networkRxBytes: 0,
                            networkTxBytes: 0,
                            volumes: [],
                        };
                    }),
                };
            };
        }
    }

    /**
     * The autoscaler's decisions 15 seconds apart, as the worker runs them, each followed by the Agents applying
     * their documents and the worker's tick that stops drained Replicas; answers the fewest Replicas serving.
     */
    async function autoscale(appId: string, decisions: number, clock: { now: number }) {
        let least = Number.POSITIVE_INFINITY;
        for (let decision = 0; decision < decisions; decision++) {
            clock.now += 15_000;
            await autoscalerService.tick(clock.now);
            least = Math.min(least, await serving(appId));
            await agentsApply(fake?.servers ?? [], () => healthy);
            await drainPasses();
            await runtimeReconcilerService.tick();
            await agentsApply(fake?.servers ?? [], () => healthy);
            least = Math.min(least, await serving(appId));
        }
        return least;
    }

    const appEvents = (appId: string) =>
        db().appEvent.findMany({
            where: { appId, reason: { startsWith: "SCALE" } },
            orderBy: { createdAt: "asc" },
            select: { reason: true, message: true },
        });

    /** An image App autoscaled between `min` and `max` at a 50 % CPU target, half a core reserved per Replica. */
    async function autoscaledApp(min: number, max: number) {
        const { appId, servers } = await seed(1);
        await appService.save({
            id: appId,
            autoscalingEnabled: true,
            autoscalingMinReplicas: min,
            autoscalingMaxReplicas: max,
            autoscalingCpuUtilization: 50,
            cpuReservation: 500,
        });
        await appService.buildAndDeploy(appId);
        await settle(appId, () => healthy);
        return { appId, servers };
    }

    it("autoscales on the Agents' CPU: out at once, kept by a deploy, in after five calm minutes, always serving", async () => {
        const { appId, servers } = await autoscaledApp(2, 4);
        expect(await liveReplicas(appId)).toHaveLength(2);
        // Half a core each is the whole reservation, twice the 50 % target.
        let cores = 0.5;
        cpuLoad(servers, () => cores);
        const clock = { now: Date.now() };

        // The first reading has nothing to compare with; the second scales out.
        expect(await autoscale(appId, 2, clock)).toBeGreaterThanOrEqual(2);
        expect(await liveReplicas(appId)).toHaveLength(4);
        expect(await serving(appId)).toBe(4);
        expect(await db().app.findUniqueOrThrow({ where: { id: appId } })).toMatchObject({ liveReplicas: 4 });
        expect(await appEvents(appId)).toEqual([
            {
                reason: "SCALED_UP",
                message: "2 → 4 Replicas: CPU use was 100% of the CPU reserved, above the 50% target.",
            },
        ]);

        // A deploy runs the four the autoscaler runs now.
        setFakeRegistry(registry(v2));
        const next = await appService.buildAndDeploy(appId);
        await settle(appId, () => healthy);
        const deployed = await liveReplicas(appId);
        expect(deployed.map(({ deploymentId }) => deploymentId)).toEqual([next, next, next, next]);

        // The new rollout needs a full five minutes from its first calm sample.
        cores = 0.05;
        expect(await autoscale(appId, 20, clock)).toBe(4);
        expect(await liveReplicas(appId)).toHaveLength(4);
        expect(await autoscale(appId, 1, clock)).toBe(2);
        await agentsApply(servers, () => healthy);
        await rolloutService.tidy();
        const remaining = await db().replica.findMany({ where: { appId }, select: { desiredState: true } });
        expect(remaining).toEqual([{ desiredState: "RUN" }, { desiredState: "RUN" }]);
        expect(await db().app.findUniqueOrThrow({ where: { id: appId } })).toMatchObject({ liveReplicas: 2 });
        expect((await appEvents(appId)).at(-1)).toEqual({
            reason: "SCALED_DOWN",
            message:
                "4 → 2 Replicas: CPU use stayed below the 50% target for 5 minutes and is 10% of the CPU reserved now. 2 is the fewest it runs.",
        });
    });

    it("runs what fits while the Servers have no room, says why once, and starts the rest when room frees", async () => {
        const { appId, servers } = await autoscaledApp(2, 6);
        // Each Server has room for two Replicas of half a core.
        await db().computeNode.updateMany({ where: { computeId: fake?.computeId }, data: { cpuMillis: 1000 } });
        cpuLoad(servers, () => 1);
        const clock = { now: Date.now() };

        await autoscale(appId, 3, clock);
        expect(await db().app.findUniqueOrThrow({ where: { id: appId } })).toMatchObject({ liveReplicas: 6 });
        expect(await serving(appId)).toBe(4);
        const waiting = (await appEvents(appId)).filter(({ reason }) => reason === "SCALE_WAITING");
        expect(waiting).toHaveLength(1);
        expect(waiting[0]?.message).toMatch(/^Autoscaling runs 4 Replicas of 6 until a Server has room: /);

        await db().computeNode.updateMany({ where: { computeId: fake?.computeId }, data: { cpuMillis: 4000 } });
        await autoscale(appId, 1, clock);
        expect(await serving(appId)).toBe(6);
    });

    it("refuses to autoscale an App without a CPU reservation, and says why", async () => {
        const { appId } = await seed(1);
        await expect(
            appService.save({
                id: appId,
                autoscalingEnabled: true,
                autoscalingMinReplicas: 2,
                autoscalingMaxReplicas: 4,
            }),
        ).rejects.toThrow(
            "Autoscaling needs a CPU reservation: its CPU target is a share of the CPU each Replica reserves.",
        );
    });

    it("stops a Preview App's Replica to make room for production, and starts it again once room frees", async () => {
        const { appId, servers } = await seed(1, ["workloads"], 1);
        const server = required(servers[0]).id;
        await db().computeNode.update({ where: { id: server }, data: { cpuMillis: 1000 } });
        const production = await db().app.findUniqueOrThrow({ where: { id: appId }, include: { environment: true } });
        const environment = await db().environment.create({
            data: {
                id: crypto.randomUUID(),
                organizationId: production.environment.organizationId,
                projectId: production.projectId,
                computeId: production.environment.computeId,
                name: "Preview",
                slug: "preview",
                type: "PREVIEW",
            },
        });
        const preview = await appService.save({
            name: "web",
            projectId: production.projectId,
            environmentId: environment.id,
            sourceType: "CONTAINER",
            containerImageSource: "ghcr.io/acme/web:latest",
            replicas: 1,
            cpuReservation: 1000,
        });
        await appService.buildAndDeploy(preview.id);
        await settle(preview.id, () => healthy);
        const yielding = required((await liveReplicas(preview.id))[0]);
        expect(yielding).toMatchObject({ serverId: server, desiredState: "RUN" });

        // Production takes the whole Server: the Preview Replica stops for it, waiting for room.
        await appService.save({ id: appId, cpuReservation: 1000 });
        await appService.buildAndDeploy(appId);
        await settle(appId, () => healthy);
        expect(await serving(appId)).toBe(1);
        expect(await liveReplicas(preview.id)).toEqual([]);
        expect(await db().replica.findUniqueOrThrow({ where: { id: yielding.id } })).toMatchObject({
            desiredState: "STOP",
            yieldedAt: expect.any(Date),
        });

        // No room yet: it waits. Room frees: a new Replica of the same version starts in its place.
        await rolloutService.tidy();
        expect(await liveReplicas(preview.id)).toEqual([]);
        await db().computeNode.update({ where: { id: server }, data: { cpuMillis: 2000 } });
        await rolloutService.tidy();
        const back = required((await liveReplicas(preview.id))[0]);
        expect(back).toMatchObject({
            serverId: server,
            desiredState: "RUN",
            deploymentId: yielding.deploymentId,
            rolloutId: yielding.rolloutId,
        });
        expect(back.id).not.toBe(yielding.id);
        expect(await db().replica.count({ where: { id: yielding.id } })).toBe(0);
    });

    it("restores the previous Replica count after a partial rollout times out", async () => {
        const { appId, servers } = await seed(2);
        await appService.buildAndDeploy(appId);
        await settle(appId, () => healthy);
        setFakeRegistry(registry(v2));
        const second = await appService.buildAndDeploy(appId);
        const digest = (await deployment(second)).imageDigest ?? "";
        let good = "";
        const behave = (r: Replica) => {
            if (!r.spec.image.endsWith(digest)) return healthy;
            good ||= r.id;
            return r.id === good ? healthy : starting;
        };
        for (let i = 0; i < 5; i++) {
            await rolloutService.follow(appId);
            await agentsApply(servers, behave);
            await drainPasses();
        }
        expect(await serving(appId)).toBe(2);
        await db().rollout.updateMany({ where: { appId, endedAt: null }, data: { progressDeadlineSeconds: 0 } });
        expect(await rolloutService.follow(appId)).toEqual([second]);
        // Another worker takes over before a rollback is reserved.
        expect(await rolloutService.openApps()).toContain(appId);
        await settle(appId, behave);
        expect(await rolloutService.openApps()).not.toContain(appId);
        await rolloutService.tidy();
        await agentsApply(servers, behave);
        expect((await deployment(second)).status).toBe("ERROR");
        expect(await db().rollout.count({ where: { appId, endedAt: null } })).toBe(0);
        expect(await serving(appId)).toBe(2);
    });

    it("drains the unready old Replica first", async () => {
        const { appId, servers } = await seed(2);
        await appService.buildAndDeploy(appId);
        await settle(appId, () => healthy);
        const bad = (await liveReplicas(appId))[1]?.id;
        assert.isDefined(bad);
        setFakeRegistry(registry(v2));
        await appService.buildAndDeploy(appId);
        await rolloutService.follow(appId);
        await agentsApply(servers, (r) => (r.id === bad ? starting : healthy));
        expect(await serving(appId)).toBe(2);
        await rolloutService.follow(appId);

        expect(await serving(appId)).toBe(2);
    });

    it("discards a scale-in calculated before a replacement rollout finished", async () => {
        const { appId } = await autoscaledApp(2, 4);
        const previous = (await liveReplicas(appId))[0].rolloutId;
        assert.isNotNull(previous);
        setFakeRegistry(registry(v2));
        await appService.save({ id: appId, autoscalingMinReplicas: 3 });
        await appService.buildAndDeploy(appId);
        await settle(appId, () => healthy);
        expect(await serving(appId)).toBe(3);

        expect(await rolloutService.scale(appId, 2, previous)).toBeUndefined();
        expect(await db().app.findUniqueOrThrow({ where: { id: appId } })).toMatchObject({ liveReplicas: 3 });
        expect(await serving(appId)).toBe(3);
        expect(await db().replica.count({ where: { appId, desiredState: "DRAIN" } })).toBe(0);
    });

    it("keeps a scaled-in Replica alive while entrances still apply the change", async () => {
        const { appId, servers } = await autoscaledApp(1, 3);
        const rolloutId = (await liveReplicas(appId))[0].rolloutId;
        assert.isNotNull(rolloutId);
        await rolloutService.scale(appId, 2, rolloutId);
        await agentsApply(servers, () => healthy);
        expect(await serving(appId)).toBe(2);
        const changed = vi.spyOn(endpointsPort, "changed").mockImplementationOnce(async () => {
            vi.useFakeTimers({ toFake: ["Date"] });
            try {
                vi.setSystemTime(Date.now() + 6000);
                await rolloutService.tidy();
                expect(await db().replica.count({ where: { appId, desiredState: "STOP" } })).toBe(0);
            } finally {
                vi.useRealTimers();
            }
            return [];
        });
        try {
            await rolloutService.scale(appId, 1, rolloutId);
            expect(changed).toHaveBeenCalled();
        } finally {
            changed.mockRestore();
        }
    });
});

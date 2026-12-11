vi.mock("undici", async (original) =>
    (await import("@/__tests__/fake-registry.utils")).withFakeRegistry(await original()),
);

import type { Server } from "node:http";
import { performance } from "node:perf_hooks";
import { type FakeServer, startFakeAgent } from "@/__tests__/fake-agent.utils";
import { startFakeRegistry } from "@/__tests__/fake-registry.utils";
import { agentsRunTheirDocuments, workloadsOf } from "@/__tests__/fake-runtime.utils";
import { createPrismaTestContext, createTestProjectAndEnvironment } from "@/__tests__/prisma-test.utils";
import { listenAsTheWorker } from "@/__tests__/worker-test.utils";
import appService from "@/server/apps/app.service";
import appVariablesService from "@/server/apps/app-variables.service";
import computeDecommissionService from "@/server/compute/compute-decommission.service";
import serverEnrollmentService from "@/server/compute/server-enrollment.service";
import deploymentSealingService, { DeploymentSealingService } from "@/server/deployments/deployment-sealing.service";
import appJobService from "@/server/jobs/app-job.service";
import cronJobPlacementService from "@/server/runtime/cron-job-placement.service";
import { ReplicaSpreadService } from "@/server/runtime/replica-spread.service";
import sealedArtifactService from "@/server/runtime/sealed-artifact.service";
import { MOVE_WAIT_MS } from "@/server/runtime/server-loss.utils";
import type { SealedBundle } from "@/shared/agent-protocol/v1/artifacts";
import { required } from "@/shared/utils/required.utils";
import runtimeReconcilerService from "@/worker/jobs/runtime-reconciler.service";
import { ServerHealthService } from "@/worker/jobs/server-health.service";

const JOB = {
    name: "nightly",
    schedule: "*/5 * * * *",
    command: "node report.js",
    enabled: true,
    timeoutMinutes: 10,
};

/**
 * A Server that joins after the Apps' last Deployments, against PostgreSQL, the real deploy path and Agent handlers,
 * the FakeAgent and the worker's signals: what runs in the Compute can run there without deploying anything.
 */
describe("A Server that joins the Compute", { timeout: 60_000 }, () => {
    const ctx = createPrismaTestContext("server-join");
    listenAsTheWorker();
    const db = () => ctx.getDataAccess().client;
    let registryServer: Server;
    let fake: Awaited<ReturnType<typeof startFakeAgent>> | undefined;

    beforeAll(async () => {
        const web = { private: false, tags: { latest: { ports: ["3000/tcp"], revision: 1 } } };
        registryServer = await startFakeRegistry({ hosts: { "ghcr.io": { repositories: { "acme/web": web } } } });
    });
    afterAll(() => {
        registryServer.close();
    });
    beforeEach(() => {
        vi.stubEnv("BETTER_AUTH_SECRET", "server-join-integration-secret");
        vi.stubEnv("FP_PLATFORM_DOMAIN", "fastploy.test");
        vi.stubEnv("FP_AGENT_GATEWAY_KEY", "server-join-integration-gateway-key-1");
        vi.spyOn(console, "warn").mockImplementation(() => undefined);
    });
    afterEach(async () => {
        await fake?.close();
        vi.unstubAllEnvs();
        vi.restoreAllMocks();
    });

    const giveRoom = () =>
        db().computeNode.updateMany({ data: { cpuMillis: 4000, memoryBytes: BigInt(8 * 1024 ** 3) } });

    /** Runs `pass`, the worker's tick and the Agents in turn until `done`; drain times pass at once. */
    async function until(done: () => Promise<boolean>, pass: () => Promise<unknown> = async () => undefined) {
        for (let round = 0; round < 60; round++) {
            await pass();
            await runtimeReconcilerService.tick();
            await agentsRunTheirDocuments(fake?.servers ?? []);
            await db().replica.updateMany({
                where: { desiredState: "DRAIN", drainingAt: { not: null } },
                data: { drainingAt: new Date(Date.now() - 60_000) },
            });
            if (await done()) return;
        }
        throw new Error("It did not happen within 60 rounds.");
    }

    /** One Server, and Apps running on it, each deployed with the variable `GREETING`. */
    async function seed(names: string[], replicas = 1) {
        fake = await startFakeAgent({ servers: 1 });
        await giveRoom();
        const { id, organizationId } = await db().compute.findUniqueOrThrow({ where: { id: fake.computeId } });
        const { project, environment } = await createTestProjectAndEnvironment("Joined", organizationId, id);
        const appIds: string[] = [];
        for (const name of names) {
            const app = await appService.save({
                name,
                projectId: project.id,
                environmentId: environment.id,
                sourceType: "CONTAINER",
                containerImageSource: "ghcr.io/acme/web:latest",
                replicas,
            });
            await appVariablesService.setValues(app.id, { GREETING: "deployed" });
            await appService.buildAndDeploy(app.id);
            appIds.push(app.id);
        }
        await until(async () => (await db().appDeployment.count({ where: { status: "APPLIED" } })) === names.length);
        return { appIds, first: required(fake.servers[0]), computeId: id, organizationId };
    }

    async function join() {
        const server = await required(fake).join();
        await giveRoom();
        return server;
    }

    async function runningOn(appId = "") {
        const rows = await db().replica.findMany({ where: { appId, desiredState: "RUN" }, select: { serverId: true } });
        return rows.map(({ serverId }) => serverId);
    }

    const deploymentIds = async () =>
        (await db().appDeployment.findMany({ orderBy: { id: "asc" }, select: { id: true } })).map(({ id }) => id);

    /** What the Server opens of the bundle its document names. */
    async function variablesOn(server: FakeServer, hash: string | null | undefined) {
        const { sealed } = await db().sealedArtifact.findUniqueOrThrow({ where: { hash: hash ?? "" } });
        const bundle = JSON.parse(server.identity.open(Buffer.from(sealed)).toString("utf8")) as SealedBundle;
        return Object.fromEntries(bundle.variables.map(({ name, value }) => [name, value]));
    }

    /** The Server lost power 50 s ago; answers the detector of a worker that watched for ten minutes. */
    async function lose(server: FakeServer) {
        server.reachable = false;
        const tenMinutesAgo = new Date(Date.now() - 600_000);
        const quietSince = new Date(Date.now() - 50_000);
        await db().agentSession.updateMany({ data: { connectedAt: tenMinutesAgo } });
        await db().agentSession.updateMany({
            where: { serverId: server.id },
            data: { closedAt: quietSince, closeReason: "lost" },
        });
        await db().serverEventCursor.update({ where: { serverId: server.id }, data: { heartbeatAt: quietSince } });
        return new ServerHealthService(tenMinutesAgo);
    }

    it("starts a lost Server's Apps without a redeploy, with the variables they ran with", async () => {
        const { appIds, first } = await seed(["web", "api"]);
        const [web, api] = appIds;
        await appVariablesService.setValues(web ?? "", { GREETING: "saved but not deployed", ADDED: "later" });
        const joined = await join();
        const deployments = await deploymentIds();

        const health = await lose(first);
        await until(
            async () => (await db().replica.count({ where: { serverId: joined.id, ready: true } })) === 2,
            () => health.tick(),
        );

        expect([await runningOn(web), await runningOn(api)]).toEqual([[joined.id], [joined.id]]);
        const replica = workloadsOf(joined)?.replicas.find(({ app }) => app === web);
        expect(await variablesOn(joined, replica?.spec.sealed)).toEqual({ GREETING: "deployed" });
        expect(await deploymentIds()).toEqual(deployments);
    });

    it("takes the Apps and Cron jobs of a Server being removed, whose sealed copies go with it", async () => {
        const { appIds, first, computeId, organizationId } = await seed(["web"]);
        const [web = ""] = appIds;
        const job = await appJobService.save(web, JOB);
        await cronJobPlacementService.reconcile(computeId);
        const joined = await join();
        const { name } = await db().computeNode.findUniqueOrThrow({ where: { id: first.id } });

        await computeDecommissionService.requestNode(organizationId, computeId, name, true);
        const cleanup = () => db().computeNodeCleanupTask.findUniqueOrThrow({ where: { nodeId: first.id } });
        await until(
            async () => (await cleanup()).mode === "UNINSTALL",
            () => computeDecommissionService.advanceDrains(),
        );

        expect(await runningOn(web)).toEqual([joined.id]);
        const cronJob = workloadsOf(joined)?.cronJobs.find(({ id }) => id === job.id);
        expect(await variablesOn(joined, cronJob?.spec.sealed)).toEqual({ GREETING: "deployed" });
        await db().computeNode.update({ where: { id: first.id }, data: { status: "ERROR" } });
        await computeDecommissionService.forgetNode(organizationId, computeId, name, name);
        expect(await db().sealedArtifact.findMany({ select: { serverId: true } })).toEqual([{ serverId: joined.id }]);
    });

    it("takes a lost Server's Cron jobs once the lease rule lets them move", async () => {
        const { appIds, first, computeId } = await seed(["web"]);
        const { id } = await appJobService.save(appIds[0] ?? "", JOB);
        await cronJobPlacementService.reconcile(computeId);
        await agentsRunTheirDocuments(required(fake).servers);
        const joined = await join();
        await joined.report(joined.journal.snapshot());
        const renewedAt = new Date(Date.now() - MOVE_WAIT_MS.cron - 20_000);
        await db().serverLease.update({ where: { serverId: first.id }, data: { renewedAt } });
        await db().computeNode.update({ where: { id: first.id }, data: { netTakeover: [joined.id] } });
        await lose(first);
        joined.journal.lease.contacts = [{ server: first.id, ageMs: MOVE_WAIT_MS.cron + 60_000 }];
        await joined.report(joined.journal.heartbeat());
        const takeOver = async () => {
            await cronJobPlacementService.takeOverFromLost(first.id, {
                signals: { noSession: true, noHandshake: true, outsideProbeFails: true },
                disturbed: false,
                observingSince: new Date(Date.now() - 3_600_000),
            });
            const owner = await db().workloadOwnership.findUniqueOrThrow({ where: { workload: `cron:${id}` } });
            return owner.serverId;
        };

        const monotonic = vi.spyOn(performance, "now").mockReturnValue(0);
        expect(await takeOver()).toBe(first.id);
        monotonic.mockReturnValue(MOVE_WAIT_MS.cron);
        await expect.poll(takeOver, { timeout: 10_000 }).toBe(joined.id);
    });

    /** By Server, how many Deployments are sealed to it. */
    async function sealedTo() {
        const rows = await db().sealedArtifact.groupBy({ by: ["serverId"], _count: true });
        return Object.fromEntries(rows.map(({ serverId, _count }) => [serverId, _count]));
    }

    it("goes on after a restart of the control plane half way, sealing nothing twice and restarting no Replica", async () => {
        const { first } = await seed(["web", "api"]);
        const running = workloadsOf(first);
        const kept = await db().sealedArtifact.findMany({ orderBy: { hash: "asc" } });
        const seal = sealedArtifactService.sealForServer.bind(sealedArtifactService);
        const stopped = vi
            .spyOn(sealedArtifactService, "sealForServer")
            .mockImplementationOnce(seal)
            .mockRejectedValue(new Error("The control plane stopped."));
        const joined = await join();
        await expect.poll(() => stopped.mock.calls.length).toBe(2);
        await expect.poll(sealedTo).toEqual({ [first.id]: 2, [joined.id]: 1 });
        stopped.mockRestore();
        const half = await db().sealedArtifact.findFirstOrThrow({ where: { serverId: joined.id } });

        await new DeploymentSealingService().sealMissing();
        expect(await sealedTo()).toEqual({ [first.id]: 2, [joined.id]: 2 });
        await new DeploymentSealingService().sealMissing();
        const after = await db().sealedArtifact.findMany({ orderBy: { hash: "asc" } });
        expect(after.filter(({ serverId }) => serverId === first.id)).toEqual(kept);
        expect(after).toContainEqual(half);
        await agentsRunTheirDocuments([first]);
        expect(workloadsOf(first)).toEqual(running);
    });

    it("repairs a Server that joined before Fastploy sealed to it, and seals to no other Compute or revoked Server", async () => {
        const { first } = await seed(["web", "api"]);
        const joined = await join();
        const revoked = await join();
        const elsewhere = await startFakeAgent({ servers: 1 });
        await expect.poll(sealedTo).toEqual({ [first.id]: 2, [joined.id]: 2, [revoked.id]: 2 });
        await serverEnrollmentService.revoke(revoked.id);
        await db().sealedArtifact.deleteMany({ where: { serverId: joined.id } });

        await new DeploymentSealingService().sealMissing();
        expect(await sealedTo()).toEqual({ [first.id]: 2, [joined.id]: 2 });
        await elsewhere.close();
    });

    it("says why a lost Server's App can't start elsewhere until its variables can be sealed again", async () => {
        const { appIds, first } = await seed(["web"]);
        const [appId = ""] = appIds;
        // Its variables came from a Zeeli Vault that was disconnected since.
        await db().appDeployment.updateMany({ data: { vaultDigest: "digest", vaultVersion: 3 } });
        const joined = await join();
        const open = () => db().alert.findMany({ where: { kind: "STUCK_ON_LOST_SERVER", resolvedAt: null } });

        const health = await lose(first);
        await health.tick();
        expect(await open()).toEqual([]);
        await db().computeNode.update({
            where: { id: first.id },
            data: { lostAt: new Date(Date.now() - 40_000) },
        });
        await expect.poll(async () => (await db().appDeployment.findFirstOrThrow()).sealError).toBeTruthy();
        await health.tick();
        const [alert] = await open();
        expect(alert).toMatchObject({ appId });
        expect(alert?.detail).toMatch(
            /^web ran on fake-server-1, .+ Server fake-server-2 doesn't hold the App's variables yet\. This Deployment's variables came from a Zeeli Vault environment that is no longer connected\./,
        );
        expect(await runningOn(appId)).toEqual([first.id]);

        await db().appDeployment.updateMany({ data: { vaultDigest: null } });
        await deploymentSealingService.sealMissing(undefined, Date.now() + 60_000);
        await until(
            async () => (await runningOn(appId)).includes(joined.id),
            () => health.tick(),
        );
        await health.tick();
        expect(await open()).toEqual([]);
        expect(await db().appDeployment.findFirstOrThrow()).toMatchObject({ sealError: null });
    });

    const MINUTE = 60_000;

    /** An App with two Replicas on its only Server, which a second one joined, and a worker's rebalancing. */
    async function lopsided() {
        const { appIds, first } = await seed(["web"], 2);
        const [appId = ""] = appIds;
        const joined = await join();
        await expect.poll(sealedTo).toEqual({ [first.id]: 1, [joined.id]: 1 });
        const spread = new ReplicaSpreadService();
        const at = Date.now();
        /** One a minute, from minute `from` to minute `to`. */
        const passes = async (from: number, to: number) => {
            for (let minute = from; minute <= to; minute++) await spread.rebalanceAll(at + minute * MINUTE);
        };
        return { appId, first, joined, passes };
    }

    it("takes one of an App's Replicas once the Compute was calm for five minutes, and then nothing moves back", async () => {
        const { appId, first, joined, passes } = await lopsided();
        const before = await runningOn(appId);
        expect(before).toEqual([first.id, first.id]);

        await passes(0, 4);
        expect(await runningOn(appId)).toEqual(before);
        await passes(5, 5);
        // Both still run while the replacement starts, and no other Replica moves meanwhile.
        expect((await runningOn(appId)).toSorted()).toEqual([first.id, first.id, joined.id].toSorted());
        await passes(6, 9);
        expect(await runningOn(appId)).toHaveLength(3);

        let least = 2;
        await until(
            async () =>
                (await runningOn(appId)).length === 2 &&
                (await db().replica.count({ where: { desiredState: "DRAIN" } })) === 0,
            async () => {
                least = Math.min(
                    least,
                    await db().replica.count({ where: { appId, ready: true, desiredState: "RUN" } }),
                );
            },
        );
        expect(least).toBe(2);
        expect((await runningOn(appId)).toSorted()).toEqual([first.id, joined.id].toSorted());
        expect(await db().appEvent.findMany({ where: { reason: "REBALANCED" } })).toMatchObject([
            { appId, serverId: first.id, message: expect.stringContaining("from fake-server-1 to fake-server-2") },
        ]);

        await passes(10, 60);
        expect((await runningOn(appId)).toSorted()).toEqual([first.id, joined.id].toSorted());
        expect(await deploymentIds()).toHaveLength(1);
    });

    it("moves no Replica of an App with a Volume, nor while a Server drains or is away or an App rolls out", async () => {
        const { appId, first, joined, passes } = await lopsided();
        const before = await db().replica.findMany({ orderBy: { id: "asc" }, select: { id: true, serverId: true } });
        const disturbances: [change: () => Promise<unknown>, undo: () => Promise<unknown>][] = [
            [
                () =>
                    db().computeNode.update({
                        where: { id: joined.id },
                        data: { drainingSince: new Date(), schedulable: false },
                    }),
                () =>
                    db().computeNode.update({
                        where: { id: joined.id },
                        data: { drainingSince: null, schedulable: true },
                    }),
            ],
            [
                () => db().computeNode.update({ where: { id: first.id }, data: { lostAt: new Date() } }),
                () => db().computeNode.update({ where: { id: first.id }, data: { lostAt: null } }),
            ],
            [
                () => db().rollout.updateMany({ data: { endedAt: null } }),
                () => db().rollout.updateMany({ data: { endedAt: new Date() } }),
            ],
            [
                () => db().app.update({ where: { id: appId }, data: { availabilityMode: "STANDARD" } }),
                () => db().app.update({ where: { id: appId }, data: { availabilityMode: "PREFER_SPREADING" } }),
            ],
            [
                () =>
                    db().appVolume.create({
                        data: { appId, containerMountPath: "/data", size: 100, serverId: first.id, state: "READY" },
                    }),
                () => db().appVolume.deleteMany(),
            ],
        ];
        for (const [index, [change, undo]] of disturbances.entries()) {
            // A Replica would move in the fifth calm minute; the disturbance starts the wait again.
            const from = index * 10;
            await passes(from, from + 4);
            await change();
            await passes(from + 5, from + 8);
            await undo();
        }
        const after = await db().replica.findMany({ orderBy: { id: "asc" }, select: { id: true, serverId: true } });
        expect(after).toEqual(before);
    });

    it("leaves a Replica where it is when its replacement does not become ready, and tries that version no more", async () => {
        const { appId, first, joined, passes } = await lopsided();
        await passes(0, 5);
        expect(await runningOn(appId)).toContain(joined.id);

        await passes(6, 16);
        expect(await runningOn(appId)).toEqual([first.id, first.id]);
        await until(async () => (await db().replica.count({ where: { replacesId: { not: null } } })) === 0);
        await passes(17, 40);
        expect(await runningOn(appId)).toEqual([first.id, first.id]);
        expect(await db().replica.count({ where: { appId, ready: true } })).toBe(2);
        const events = await db().appEvent.findMany({ where: { reason: "REBALANCED" }, orderBy: { createdAt: "asc" } });
        expect(events.map(({ message }) => message)).toEqual([
            expect.stringMatching(/^Moves from fake-server-1 to fake-server-2/),
            expect.stringMatching(/^Stays on fake-server-1: its replacement on fake-server-2/),
        ]);
    });
});

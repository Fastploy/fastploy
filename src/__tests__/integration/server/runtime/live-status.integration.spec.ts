import { openTestSession } from "@/__tests__/agent-identity-test.utils";
import { type FakeServer, startFakeAgent } from "@/__tests__/fake-agent.utils";
import { createPrismaTestContext, createTestProjectAndEnvironment } from "@/__tests__/prisma-test.utils";
import runtimeAlertsService from "@/server/alerts/runtime-alerts.service";
import { STAYS_SHORT_OF_DISK } from "@/server/alerts/runtime-alerts.utils";
import appEventService from "@/server/apps/app-event.service";
import agentSessionService from "@/server/compute/agent-session.service";
import computeStatusService from "@/server/compute/compute-status.service";
import appDeploymentService from "@/server/deployments/app-deployment.service";
import deploymentLiveStatusService from "@/server/deployments/deployment-live-status.service";
import runtimeClient from "@/server/runtime/runtime-client";
import workloadDesiredService from "@/server/runtime/workload-desired.service";
import { AGENT_CAPABILITIES } from "@/shared/agent-protocol/v1/capabilities";
import type { AgentContainerStatus } from "@/shared/agent-protocol/v1/runtime";

const MINUTE = 60_000;

/** A container that started and passed its checks a minute ago. */
const healthy = (): Partial<AgentContainerStatus> => ({
    phase: "RUNNING",
    ready: true,
    startedAt: new Date(Date.now() - MINUTE).toISOString(),
    readySince: new Date(Date.now() - MINUTE).toISOString(),
});
const exited = (code: number, oomKilled: boolean): Partial<AgentContainerStatus> => ({
    phase: "BACKOFF",
    ready: false,
    restarts: 3,
    crashes: 3,
    message: `The container exited with code ${code}; it starts again in 40s.`,
    lastExit: { code, signal: null, oomKilled, finishedAt: new Date().toISOString(), output: "Error: cannot connect" },
});
const crashing = () => exited(1, false);
const outOfMemory = () => exited(137, true);
const pullFailing = (): Partial<AgentContainerStatus> => ({
    phase: "BACKOFF",
    ready: false,
    message: "the image ghcr.io/acme/web:latest could not be pulled: not found; Fastploy tries again in 20s.",
});

/**
 * Live status, App events and Alerts read from PostgreSQL, against the real report handler and the
 * FakeAgent: an App's two Replicas, one on each of two Servers, whose containers the fake Agents report; the
 * Compute's status follows the Servers' sessions and heartbeats; and every Alert kind the runtime's rows source opens
 * and resolves once. Nothing here reaches a Compute.
 */
describe("live status, App events and Alerts on the runtime", () => {
    const ctx = createPrismaTestContext("runtime-live-status");
    const db = () => ctx.getDataAccess().client;
    let fake: Awaited<ReturnType<typeof startFakeAgent>> | undefined;

    beforeEach(() => {
        vi.stubEnv("BETTER_AUTH_SECRET", "live-status-integration-secret");
        vi.stubEnv("FP_PLATFORM_DOMAIN", "fastploy.test");
        vi.stubEnv("FP_AGENT_GATEWAY_KEY", "live-status-integration-gateway-key-0001");
        // Every Server looks quiet right after the control plane starts; these checks judge as a running one does.
        vi.spyOn(process, "uptime").mockReturnValue(3600);
    });
    afterEach(async () => {
        await fake?.close();
        vi.unstubAllEnvs();
        vi.restoreAllMocks();
    });

    /** A running App of two Replicas, `r-a` on the first Server and `r-b` on the second, both reported healthy. */
    async function runningApp() {
        fake = await startFakeAgent({ servers: 2 });
        const servers = fake.servers as [FakeServer, FakeServer];
        const compute = await db().compute.update({ where: { id: fake.computeId }, data: { status: "READY" } });
        const { project, environment } = await createTestProjectAndEnvironment(
            "live-status",
            compute.organizationId,
            compute.id,
        );
        const app = await db().app.create({
            data: { name: "web", projectId: project.id, environmentId: environment.id, sourceType: "CONTAINER" },
        });
        const deployment = await db().appDeployment.create({
            data: {
                id: crypto.randomUUID(),
                appId: app.id,
                encryptedApp: "unused",
                forceBuild: false,
                trigger: "deploy",
                status: "APPLIED",
                image: "ghcr.io/acme/web:latest",
            },
        });
        const accepted = new Date(Date.now() - 10 * MINUTE);
        await db().rollout.create({
            data: {
                deploymentId: deployment.id,
                appId: app.id,
                strategy: "ROLLING",
                replicas: 2,
                drainSeconds: 5,
                minReadySeconds: 0,
                progressDeadlineSeconds: 600,
                startedAt: accepted,
                acceptedAt: accepted,
                endedAt: accepted,
            },
        });
        const replicaIds = ["r-a", "r-b"] as const;
        for (const [index, id] of replicaIds.entries()) {
            await db().replica.create({
                data: {
                    id,
                    appId: app.id,
                    environmentId: environment.id,
                    deploymentId: deployment.id,
                    serverId: servers[index]?.id ?? "",
                    createdAt: accepted,
                },
            });
        }
        /** Reports the Replica's container as the fake Agent of its Server observes it. */
        const report = async (id: (typeof replicaIds)[number], status: Partial<AgentContainerStatus>) => {
            const server = servers[replicaIds.indexOf(id)] as FakeServer;
            const container: AgentContainerStatus = {
                id,
                app: app.id,
                environment: environment.id,
                phase: "RUNNING",
                ready: false,
                restarts: 0,
                crashes: 0,
                startedAt: null,
                readySince: null,
                lastExit: null,
                message: null,
                ports: [3000],
                address: null,
                ...status,
            };
            const batch = server.journal.events([{ replica: id, container }]);
            expect((await server.report(batch)).status).toBe(200);
        };
        // Each Server's first report is its snapshot, which starts its journal's epoch.
        for (const server of servers) expect((await server.report(server.journal.snapshot())).status).toBe(200);
        await report("r-a", healthy());
        await report("r-b", healthy());
        const status = async () => (await deploymentLiveStatusService.statusOf([app.id]))[0];
        return { servers, compute, app, deployment, report, status };
    }

    const openAlerts = async (kind: string) =>
        (
            await db().alert.findMany({ where: { kind: kind as never, resolvedAt: null }, select: { subjectId: true } })
        ).map(({ subjectId }) => subjectId);
    const resolvedAlerts = async (kind: string) =>
        db().alert.count({ where: { kind: kind as never, resolvedAt: { not: null } } });

    it("reads a running App, then a partly ready one, from the Replica rows, without asking the Compute", async () => {
        const { report, status } = await runningApp();
        const clients = [vi.spyOn(runtimeClient, "liveReplicas"), vi.spyOn(runtimeClient, "target")];

        expect(await status()).toMatchObject({ deploymentStatus: "DEPLOYED", replicas: 2, readyReplicas: 2 });
        await report("r-b", crashing());
        // "Running · 1 of 2 Replicas ready", with the Agent's words behind it.
        expect(await status()).toMatchObject({
            deploymentStatus: "DEPLOYED",
            replicas: 2,
            readyReplicas: 1,
            notReadyReason: "The container exited with code 1; it starts again in 40s.",
        });
        await runtimeAlertsService.checkReplicas();
        for (const client of clients) expect(client).not.toHaveBeenCalled();
    });

    it("lists the App's events from the Servers' reports, named by Replica, newest first", async () => {
        const { app, report } = await runningApp();
        await report("r-b", crashing());

        const events = await appEventService.listForApp(app.id);
        expect(events[0]).toMatchObject({ replica: "r-b", reason: "EXITED", type: "Warning" });
        expect(events.map(({ reason }) => reason)).toEqual(expect.arrayContaining(["STARTED", "READY"]));
        expect(events.every(({ replica }) => ["r-a", "r-b"].includes(replica))).toBe(true);

        await appEventService.prune(new Date(Date.now() + 8 * 24 * 60 * MINUTE));
        expect(await appEventService.listForApp(app.id)).toEqual([]);
    });

    it("reads Apps Unknown, never Failed, while no Server is connected, and the Compute ready again once one is", async () => {
        const { servers, compute, status } = await runningApp();
        const sessions = await db().agentSession.findMany({ where: { closedAt: null } });
        for (const session of sessions) await agentSessionService.report(session.gatewayInstance, [], [session.id]);

        // Heartbeats stop: the Compute reads unreachable once the last one is older than three missed beats.
        await computeStatusService.refresh(undefined, new Date(Date.now() + MINUTE));
        expect((await db().compute.findUniqueOrThrow({ where: { id: compute.id } })).status).toBe("UNREACHABLE");
        expect(await status()).toMatchObject({ deploymentStatus: "UNKNOWN", errorMessage: null, hasDeployment: true });

        await runtimeAlertsService.checkServers(new Date(Date.now() + 6 * MINUTE));
        expect((await openAlerts("SERVER_OFFLINE")).sort()).toEqual(servers.map(({ id }) => id).sort());

        // A session opens again: the Compute is ready at once, and the Server's Alert resolves.
        const [first] = servers;
        await openTestSession(first.id, first.identity, fake?.gatewayUrl ?? "", AGENT_CAPABILITIES);
        expect((await db().compute.findUniqueOrThrow({ where: { id: compute.id } })).status).toBe("READY");
        expect((await status())?.deploymentStatus).toBe("DEPLOYED");
        await runtimeAlertsService.checkServers(new Date(Date.now() + 6 * MINUTE));
        expect(await openAlerts("SERVER_OFFLINE")).toEqual([servers[1].id]);
        expect(await resolvedAlerts("SERVER_OFFLINE")).toBe(1);
    });

    it("counts no Replica on a lost Server as ready, lists its Server as lost, and reads the App Unknown once none is left", async () => {
        const { servers, app, status } = await runningApp();
        const [first, second] = servers;
        const lose = (id: string) => db().computeNode.update({ where: { id }, data: { lostAt: new Date() } });

        // The rows stay as the lost Server last reported them: a returning copy is never started or served.
        await lose(second.id);
        const partly = await status();
        expect(partly).toMatchObject({ deploymentStatus: "DEPLOYED", replicas: 2, readyReplicas: 1 });
        expect(partly?.serverReason).toMatch(/was lost, so the Replica there serves nothing\./);
        const listed = await runtimeClient.liveReplicas(app.id);
        expect(listed.map(({ id, phase, serverReach }) => [id, phase, serverReach])).toEqual([
            ["r-a", "RUNNING", "CONNECTED"],
            ["r-b", "RUNNING", "LOST"],
        ]);

        await lose(first.id);
        expect(await status()).toMatchObject({ deploymentStatus: "UNKNOWN", readyReplicas: 0, errorMessage: null });
    });

    it("counts no Replica on a Server that can't be reached as ready, before it is declared lost", async () => {
        const { servers, app } = await runningApp();
        const [session] = await db().agentSession.findMany({ where: { serverId: servers[1].id, closedAt: null } });
        await agentSessionService.report(session?.gatewayInstance ?? "", [], [session?.id ?? ""]);

        // Three heartbeats missed; the first Server's session is still open.
        const later = new Date(Date.now() + MINUTE);
        const [partly] = await deploymentLiveStatusService.statusOf([app.id], later);
        expect(partly).toMatchObject({ deploymentStatus: "DEPLOYED", replicas: 2, readyReplicas: 1 });
        expect(partly?.serverReason).toMatch(
            /can't be reached, so Fastploy can't tell whether the Replica there runs\./,
        );
        const listed = await runtimeClient.liveReplicas(app.id, later);
        expect(listed.map(({ serverReach }) => serverReach)).toEqual(["CONNECTED", "UNREACHABLE"]);
    });

    it("opens Server unhealthy once its Agent's cleanup left the disk short for 10 minutes, and resolves it once it is not", async () => {
        const { servers } = await runningApp();
        const [first] = servers;
        first.journal.pressure = { memory: false, disk: true, pids: false };
        expect((await first.report(first.journal.heartbeat())).status).toBe(200);

        const start = Date.now();
        const checkAfter = (minutes: number) => runtimeAlertsService.checkServers(new Date(start + minutes * MINUTE));
        const heartbeatAt = (minutes: number) =>
            db().serverEventCursor.updateMany({ data: { heartbeatAt: new Date(start + minutes * MINUTE) } });
        await checkAfter(0);
        await heartbeatAt(9);
        await checkAfter(9);
        expect(await openAlerts("SERVER_UNHEALTHY")).toEqual([]);
        await heartbeatAt(10);
        await checkAfter(10);
        const [alert] = await db().alert.findMany({ where: { kind: "SERVER_UNHEALTHY", resolvedAt: null } });
        expect(alert).toMatchObject({ subjectId: first.id });
        expect(alert?.detail).toBe(STAYS_SHORT_OF_DISK);

        first.journal.pressure = { memory: false, disk: false, pids: false };
        expect((await first.report(first.journal.heartbeat())).status).toBe(200);
        await runtimeAlertsService.checkServers();
        expect(await openAlerts("SERVER_UNHEALTHY")).toEqual([]);
        expect(await resolvedAlerts("SERVER_UNHEALTHY")).toBe(1);
    });

    it("keeps an open Alert about disk through a worker restart, and adds disk to another only after 10 minutes", async () => {
        const { servers } = await runningApp();
        const [first] = servers;
        const { compute } = await db().computeNode.findUniqueOrThrow({
            where: { id: first.id },
            include: { compute: true },
        });
        const open = (detail: string) =>
            db().alert.create({
                data: {
                    organizationId: compute.organizationId,
                    kind: "SERVER_UNHEALTHY",
                    subjectId: first.id,
                    subjectName: "Server",
                    path: "/compute",
                    openKey: `SERVER_UNHEALTHY:${first.id}`,
                    detail,
                },
            });
        const detailAfterCheck = async () => {
            await runtimeAlertsService.checkServers();
            return (await db().alert.findFirst({ where: { kind: "SERVER_UNHEALTHY", resolvedAt: null } }))?.detail;
        };
        first.journal.pressure = { memory: true, disk: true, pids: false };
        expect((await first.report(first.journal.heartbeat())).status).toBe(200);
        // This process has not seen the disk short before, as after a restart.
        await open("The Server is low on memory.");
        expect(await detailAfterCheck()).not.toContain(STAYS_SHORT_OF_DISK);

        await db().alert.deleteMany();
        await open(STAYS_SHORT_OF_DISK);
        expect(await detailAfterCheck()).toContain(STAYS_SHORT_OF_DISK);
    });

    it.each([
        ["REPLICA_CRASH_LOOP", crashing, /exit/i],
        ["REPLICA_OUT_OF_MEMORY", outOfMemory, /memory/i],
        ["IMAGE_PULL_FAILED", pullFailing, /image/i],
    ] as const)(
        "opens %s from a Replica's row and resolves it once the Replica runs",
        async (kind, behaviour, words) => {
            const { app, report } = await runningApp();
            await report("r-b", behaviour());

            await runtimeAlertsService.checkReplicas();
            const [alert] = await db().alert.findMany({ where: { kind, resolvedAt: null } });
            expect(alert).toMatchObject({ subjectId: app.id, appId: app.id });
            expect(alert?.detail).toMatch(words);

            await report("r-b", healthy());
            await runtimeAlertsService.checkReplicas();
            expect(await openAlerts(kind)).toEqual([]);
            expect(await resolvedAlerts(kind)).toBe(1);
        },
    );

    it("leaves the Alerts of an App it can't judge as they are, and ends the check", async () => {
        const { app, report } = await runningApp();
        await report("r-b", crashing());
        await runtimeAlertsService.checkReplicas();
        const logged = vi.spyOn(console, "error").mockImplementation(() => undefined);
        vi.spyOn(workloadDesiredService, "specOf").mockRejectedValue(new Error("unreadable"));

        await runtimeAlertsService.checkReplicas();

        expect(await openAlerts("REPLICA_CRASH_LOOP")).toEqual([app.id]);
        expect(logged).toHaveBeenCalledExactlyOnceWith(expect.stringContaining(app.id), new Error("unreadable"));
    });

    it("opens no crash Alert for a Replica that crashed once as its Server came back from a restart, and one once it keeps crashing", async () => {
        const { app, report } = await runningApp();
        // The Server restarted: its containers were gone, so the Agent started r-b afresh, which is no crash, and
        // counts its crashes in a row from 0. It exited once, as its database was not up yet, then ran.
        const exitedOnce = {
            code: 1,
            signal: null,
            oomKilled: false,
            finishedAt: new Date().toISOString(),
            output: "",
        };
        await report("r-b", { phase: "STARTING", startedAt: new Date().toISOString() });
        await report("r-b", {
            phase: "BACKOFF",
            restarts: 1,
            crashes: 1,
            lastExit: exitedOnce,
            message: "The container exited with code 1; it starts again in 10s.",
        });
        await report("r-b", { ...healthy(), restarts: 1, crashes: 1, lastExit: exitedOnce });

        await runtimeAlertsService.checkReplicas();
        expect(await openAlerts("REPLICA_CRASH_LOOP")).toEqual([]);

        // It crashes again: a crash loop after the restart still opens the Alert.
        await report("r-b", {
            phase: "BACKOFF",
            restarts: 2,
            crashes: 2,
            lastExit: { ...exitedOnce, finishedAt: new Date().toISOString() },
            message: "The container exited with code 1; it starts again in 20s.",
        });
        await runtimeAlertsService.checkReplicas();
        expect(await openAlerts("REPLICA_CRASH_LOOP")).toEqual([app.id]);
    });

    it("opens App not running after five minutes without ready Replicas, and resolves it once one is ready", async () => {
        const { app, report } = await runningApp();
        await report("r-a", crashing());
        await report("r-b", crashing());

        const now = Date.now();
        await runtimeAlertsService.checkReplicas(new Date(now));
        expect(await openAlerts("APP_NOT_RUNNING")).toEqual([]);
        await runtimeAlertsService.checkReplicas(new Date(now + 6 * MINUTE));
        const [alert] = await db().alert.findMany({ where: { kind: "APP_NOT_RUNNING", resolvedAt: null } });
        expect(alert).toMatchObject({ subjectId: app.id });
        expect(alert?.detail).toMatch(/^No Replica has been ready since/);

        // One ready Replica of two: the App serves again, short of one.
        await report("r-a", healthy());
        await runtimeAlertsService.checkReplicas(new Date(now + 7 * MINUTE));
        const [partly] = await db().alert.findMany({ where: { kind: "APP_NOT_RUNNING", resolvedAt: null } });
        expect(partly?.detail).toMatch(
            /^Only 1 of 2 Replicas have been ready since .+; the App still serves from that one\./,
        );

        await report("r-b", healthy());
        await runtimeAlertsService.checkReplicas(new Date(now + 8 * MINUTE));
        expect(await openAlerts("APP_NOT_RUNNING")).toEqual([]);
        expect(await resolvedAlerts("APP_NOT_RUNNING")).toBe(1);
    });

    it("reads an App a Volume move stopped as Moving, with no App not running Alert, until it starts again", async () => {
        const { app, compute, servers, report, status } = await runningApp();
        const move = await db().volumeMove.create({
            data: {
                computeId: compute.id,
                volumeId: "volume-1",
                sourceServerId: servers[0].id,
                targetServerId: servers[1].id,
                appIds: [app.id],
            },
        });
        // It runs while its Volume is copied.
        expect((await status())?.deploymentStatus).not.toBe("MOVING");
        await db().volumeMove.update({ where: { id: move.id }, data: { phase: "STOPPING" } });
        await db().replica.updateMany({ where: { appId: app.id }, data: { desiredState: "STOP" } });
        await report("r-a", { phase: "STOPPED", ready: false });
        await report("r-b", { phase: "STOPPED", ready: false });

        expect(await status()).toMatchObject({ deploymentStatus: "MOVING", errorMessage: null });
        const now = Date.now();
        await runtimeAlertsService.checkReplicas(new Date(now));
        await runtimeAlertsService.checkReplicas(new Date(now + 6 * MINUTE));
        expect(await openAlerts("APP_NOT_RUNNING")).toEqual([]);

        await db().volumeMove.update({ where: { id: move.id }, data: { phase: "MOVED", appsStartedAt: new Date() } });
        expect((await status())?.deploymentStatus).toBe("ERROR");
    });

    it("opens Deployment failed when a rollout fails, and resolves it when the next one finishes", async () => {
        const { app, deployment, status } = await runningApp();
        const failing = await db().appDeployment.create({
            data: {
                id: crypto.randomUUID(),
                appId: app.id,
                encryptedApp: "unused",
                forceBuild: false,
                trigger: "deploy",
                status: "DEPLOYING",
            },
        });

        expect(await appDeploymentService.finishRollout(app.id, failing.id, "Every Replica keeps crashing.")).toBe(
            true,
        );
        expect(await openAlerts("DEPLOYMENT_FAILED")).toEqual([app.id]);
        // The failure shows, while the previous version still serves.
        expect(await status()).toMatchObject({
            deploymentStatus: "ERROR",
            errorMessage: "Every Replica keeps crashing.",
            readyReplicas: 2,
        });

        await db().appDeployment.update({ where: { id: deployment.id }, data: { status: "DEPLOYING" } });
        await db().appDeployment.delete({ where: { id: failing.id } });
        expect(await appDeploymentService.finishRollout(app.id, deployment.id)).toBe(true);
        expect(await openAlerts("DEPLOYMENT_FAILED")).toEqual([]);
        expect(await resolvedAlerts("DEPLOYMENT_FAILED")).toBe(1);
    });
});

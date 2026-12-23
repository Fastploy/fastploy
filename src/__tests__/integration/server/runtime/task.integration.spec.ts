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
import { type FakeServer, startFakeAgent } from "@/__tests__/fake-agent.utils";
import { type FakeImage, setFakeRegistry, startFakeRegistry } from "@/__tests__/fake-registry.utils";
import { createPrismaTestContext, createTestProjectAndEnvironment } from "@/__tests__/prisma-test.utils";
import appService from "@/server/apps/app.service";
import { backupTaskSource, runnerContainer } from "@/server/backups/backup-task.utils";
import agentWorkService from "@/server/compute/agent-work.service";
import deploymentCancelService from "@/server/deployments/deployment-cancel.service";
import { dlog } from "@/server/deployments/deployment-logs.service";
import appJobService from "@/server/jobs/app-job.service";
import appJobRunService from "@/server/jobs/app-job-run.service";
import rolloutService from "@/server/runtime/rollout.service";
import taskService from "@/server/runtime/task.service";
import { closeListenConnection } from "@/server/signals/notify";
import type { AgentWorkItem } from "@/shared/agent-protocol/v1";
import { netConfigZodModel } from "@/shared/agent-protocol/v1/net";
import {
    type AgentContainerStatus,
    type AgentTaskRun,
    taskRunZodModel,
    workloadsDesiredZodModel,
} from "@/shared/agent-protocol/v1/runtime";

const image = (revision: number): FakeImage => ({ ports: ["3000/tcp"], revision });
const registry = (revision: number) => ({
    hosts: { "ghcr.io": { repositories: { "acme/web": { private: false, tags: { latest: image(revision) } } } } },
});

const MINUTE_AGO = () => new Date(Date.now() - 60_000).toISOString();

type TaskRunItem = AgentWorkItem & { payload: AgentTaskRun };

/**
 * Tasks against PostgreSQL and the FakeAgent: the pre-deploy step and commands run as `task.run` items on
 * one Server, which answers as the Agent's tasks do: RUNNING with the container's address, then how it ended.
 */
// Each test drives the worker, the reconciler and the fake Agents through whole deploys, round by round: a few seconds
// alone, past Vitest's 20 on a busy CI machine, so each has a minute.
describe("tasks on the runtime", { timeout: 60_000 }, () => {
    const ctx = createPrismaTestContext("runtime-tasks");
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
        vi.stubEnv("BETTER_AUTH_SECRET", "runtime-tasks-integration-secret");
        vi.stubEnv("FP_PLATFORM_DOMAIN", "fastploy.test");
        vi.stubEnv("FP_AGENT_GATEWAY_KEY", "runtime-tasks-integration-gateway-key-1");
    });
    afterEach(async () => {
        await fake?.close();
        vi.unstubAllEnvs();
    });

    async function seed() {
        fake = await startFakeAgent({ servers: 2 });
        await db().computeNode.updateMany({
            where: { computeId: fake.computeId },
            data: { cpuMillis: 4000, memoryBytes: BigInt(8 * 1024 ** 3) },
        });
        const compute = await db().compute.findUniqueOrThrow({ where: { id: fake.computeId } });
        const { project, environment } = await createTestProjectAndEnvironment(
            "Tasks",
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
        return { appId: app.id, servers: fake.servers };
    }

    /** Each Agent takes its pending items and runs its Replicas healthy. */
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

    /** Delivers every Server's work until one received a `task.run` item, and answers it with its Server. */
    async function nextTask(servers: FakeServer[], seen = new Set<string>()) {
        for (let round = 0; round < 200; round++) {
            for (const server of servers) {
                await agentWorkService.deliver(server.id);
                const item = server.operations("task.run").find(({ id }) => !seen.has(id));
                if (item)
                    return { server, item: { ...item, payload: taskRunZodModel.parse(item.payload) } as TaskRunItem };
            }
            await new Promise((resolve) => setImmediate(resolve));
        }
        throw new Error("No Server received a task.run item.");
    }

    /** The members of the Servers' latest net.config in a role, TASK unless named. */
    async function taskMembers(servers: FakeServer[], wanted = "TASK") {
        for (const server of servers) await agentWorkService.deliver(server.id);
        const document = servers[0]?.latest("net.config");
        if (!document) return [];
        const { members } = netConfigZodModel.parse(document.payload).isolation;
        return members.filter(({ role }) => role === wanted).map(({ address }) => address);
    }

    /** The Agent's RUNNING answer to a task.run item, with the task's address. */
    const running = (item: TaskRunItem, address: string) => ({
        workId: item.id,
        attempt: 1,
        state: "RUNNING" as const,
        output: null,
        error: null,
        data: { address, exitCode: null, oomKilled: false, timedOut: false, cancelled: false, fenced: false },
    });

    const cancels = (server: FakeServer) => server.operations("task.cancel").map(({ payload }) => payload);

    const deployment = (id: string) => db().appDeployment.findUniqueOrThrow({ where: { id } });

    it("runs the pre-deploy step once, as a task that reaches what the App reaches, before the new version starts", async () => {
        const { appId, servers } = await seed();
        const first = await appService.buildAndDeploy(appId);
        await settle(appId);
        expect(await deployment(first)).toMatchObject({ status: "APPLIED" });
        await appService.save({ id: appId, preDeployCommand: "yarn db:migrate" });

        setFakeRegistry(registry(2));
        const deploying = appService.buildAndDeploy(appId);
        const { server, item } = await nextTask(servers);
        expect(item.payload.spec.command).toEqual(["sh", "-c", "yarn db:migrate"]);
        expect(item.payload.role).toBe("TASK");
        expect(item.payload.spec.sealed).toMatch(/^[0-9a-f]{64}$/);
        // Not a Replica of the new version yet, and the step's container reaches what the App reaches.
        expect(await db().rollout.count({ where: { appId, endedAt: null } })).toBe(0);
        const address = server.addressOf(item.id);
        await server.sendResult({
            workId: item.id,
            attempt: 1,
            state: "RUNNING",
            output: null,
            error: null,
            data: {
                address,
                exitCode: null,
                oomKilled: false,
                timedOut: false,
                cancelled: false,
                fenced: false,
            },
        });
        expect(await taskMembers(servers)).toEqual([address]);
        // Delivered again, as after a lost answer: the Agent's journal answers it, and nothing runs twice.
        await agentWorkService.deliver(server.id);
        server.streams.logs = () => [{ time: new Date().toISOString(), stream: "stdout", log: "migrated 3" }];
        await server.sendResult({
            workId: item.id,
            attempt: 1,
            state: "SUCCEEDED",
            output: null,
            error: null,
            data: {
                address,
                exitCode: 0,
                oomKilled: false,
                timedOut: false,
                cancelled: false,
                fenced: false,
            },
        });
        const second = await deploying;
        await settle(appId);
        expect(await deployment(second)).toMatchObject({ status: "APPLIED" });
        expect(await db().task.count()).toBe(1);
        const delivered = servers.flatMap((each) => each.operations("task.run").map(({ id }) => id));
        expect(new Set(delivered)).toEqual(new Set([item.id]));
        expect(await taskMembers(servers)).toEqual([]);
        expect(dlog).toHaveBeenCalledWith(second, "Pre-deploy step finished.");
    });

    it("runs the backup runner's task as a backup, which reaches its storage and its database, not as its App's task", async () => {
        const { appId, servers } = await seed();
        vi.stubEnv("FP_BACKUP_RUNNER_IMAGE", `ghcr.io/fastploy/backup-runner@sha256:${"a".repeat(64)}`);
        await taskService.startOwn({
            appId,
            source: backupTaskSource("run-1", 1),
            timeoutSeconds: 60,
            placement: "ANY",
            needs: [],
            main: runnerContainer({} as Parameters<typeof runnerContainer>[0]),
            sidecars: [],
        });
        const { server, item } = await nextTask(servers);
        expect(item.payload.role).toBe("BACKUP");
        const address = server.addressOf(item.id);
        await server.sendResult(running(item, address));
        expect(await taskMembers(servers, "BACKUP")).toEqual([address]);
        expect(await taskMembers(servers)).toEqual([]);
    });

    it("fails the deploy when the pre-deploy step fails, and the old version keeps serving", async () => {
        const { appId, servers } = await seed();
        const second = await appService.buildAndDeploy(appId);
        await settle(appId);
        await appService.save({ id: appId, preDeployCommand: "yarn db:migrate" });

        setFakeRegistry(registry(3));
        const failing = appService.buildAndDeploy(appId);
        const failed = await nextTask(servers);
        await failed.server.runTask(failed.item, { exitCode: 2 });
        await expect(failing).rejects.toThrow("Pre-deploy step failed: the command exited with code 2.");
        const [third] = await db().appDeployment.findMany({ where: { appId }, orderBy: { createdAt: "desc" } });
        expect(third).toMatchObject({ status: "ERROR", failedStage: "PREDEPLOY" });
        const serving = await db().replica.findMany({ where: { appId, desiredState: "RUN", ready: true } });
        expect(serving.map(({ deploymentId }) => deploymentId)).toEqual([second]);
    });

    it("fails the deploy or the run whose task its Server lost, starts neither again, and the old version serves", async () => {
        const { appId, servers } = await seed();
        const first = await appService.buildAndDeploy(appId);
        await settle(appId);
        await appService.save({ id: appId, preDeployCommand: "yarn db:migrate" });
        setFakeRegistry(registry(4));
        const failing = appService.buildAndDeploy(appId);
        const step = await nextTask(servers);
        await step.server.runTask(step.item, { exitCode: null, lost: true });
        await expect(failing).rejects.toThrow("Pre-deploy step failed: its Server restarted or lost it");
        const serving = await db().replica.findMany({ where: { appId, desiredState: "RUN", ready: true } });
        expect(serving.map(({ deploymentId }) => deploymentId)).toEqual([first]);

        const runId = await appJobService.runCommand(appId, "./seed.sh", 15);
        const command = await nextTask(servers, new Set([step.item.id]));
        await command.server.runTask(command.item, { exitCode: null, lost: true });
        expect(await appJobService.getRun(appId, runId)).toMatchObject({
            status: "FAILED",
            failureReason: "UNKNOWN",
            failure: expect.stringContaining("so Fastploy does not run it again by itself"),
        });

        for (const server of servers) await agentWorkService.deliver(server.id);
        const delivered = servers.flatMap((server) => server.operations("task.run").map(({ id }) => id));
        expect(new Set(delivered)).toEqual(new Set([step.item.id, command.item.id]));
    });

    it("runs a command with its exit code and output, and cancels one", async () => {
        const { appId, servers } = await seed();
        await appService.buildAndDeploy(appId);
        await settle(appId);

        const runId = await appJobService.runCommand(appId, "echo hi; exit 3", 5);
        const { server, item } = await nextTask(servers);
        expect(item.payload).toMatchObject({ app: appId, timeoutSeconds: 300 });
        server.streams.logs = (id) =>
            id === item.payload.id ? [{ time: "2026-12-07T10:00:00.000Z", stream: "stdout", log: "hi" }] : 404;
        await server.runTask(item, { exitCode: 3 });
        expect(await appJobService.getRun(appId, runId)).toMatchObject({
            id: runId,
            status: "FAILED",
            exitCode: 3,
            failureReason: "EXIT_CODE",
            failure: "the command exited with code 3.",
        });
        expect(await appJobService.getRunLogs(appId, runId)).toContain("hi");

        const cancelled = await appJobService.runCommand(appId, "sleep 600", 15);
        const running = await nextTask(servers, new Set([item.id]));
        await appJobRunService.cancel(cancelled);
        await agentWorkService.deliver(running.server.id);
        expect(cancels(running.server)).toEqual([{ id: running.item.payload.id }]);
        await running.server.runTask(running.item, { exitCode: 143, cancelled: true });
        const end = { status: "CANCELLED", exitCode: 143, failure: undefined, failureReason: undefined };
        expect(await appJobService.getRun(appId, cancelled)).toMatchObject(end);
        // Again, as after a lost answer.
        await appJobRunService.cancel(cancelled);
        expect(await appJobService.getRun(appId, cancelled)).toMatchObject(end);
    });

    it("never starts a run cancelled before its Server got it, and cancels one its Server may have", async () => {
        const { appId, servers } = await seed();
        await appService.buildAndDeploy(appId);
        await settle(appId);
        const deliver = async () => {
            for (const server of servers) await agentWorkService.deliver(server.id);
        };

        const waiting = await appJobService.runCommand(appId, "./seed.sh", 15);
        await appJobRunService.cancel(waiting);
        await deliver();
        expect(servers.flatMap((server) => server.operations("task.run"))).toEqual([]);
        expect(servers.flatMap(cancels)).toEqual([]);
        expect(await appJobService.getRun(appId, waiting)).toMatchObject({ status: "CANCELLED" });

        // The Agent's answer was lost, so it may run the task, and only it can say how the run ends.
        const taken = await appJobService.runCommand(appId, "./seed.sh", 15);
        const answers = servers.map(({ answer }) => answer);
        for (const server of servers) server.answer = (item) => (item.kind === "task.run" ? 500 : { state: "RUNNING" });
        await deliver();
        await appJobRunService.cancel(taken);
        await deliver();
        expect(await appJobService.getRun(appId, taken)).toMatchObject({ status: "RUNNING" });
        for (const [index, server] of servers.entries()) server.answer = answers[index] ?? server.answer;
        const { server, item } = await nextTask(servers);
        expect(cancels(server)).toContainEqual({ id: item.payload.id });
        await server.runTask(item, { exitCode: 143, cancelled: true });
        expect(await appJobService.getRun(appId, taken)).toMatchObject({ status: "CANCELLED" });
    });

    it("stops a run on its Server once the client that followed it is silent, and no other run", async () => {
        const { appId, servers } = await seed();
        await appService.buildAndDeploy(appId);
        await settle(appId);
        const followed = await appJobService.runCommand(appId, "sleep 600", 15, true);
        const first = await nextTask(servers);
        await appJobService.runCommand(appId, "sleep 600", 15);
        await nextTask(servers, new Set([first.item.id]));
        const sentCancels = async () => {
            for (const server of servers) await agentWorkService.deliver(server.id);
            return servers.flatMap(cancels);
        };

        await appJobRunService.sweep(new Date(Date.now() + 4 * 60_000));
        expect(await sentCancels()).toEqual([]);

        const { followedUntil: before } = await db().appJobRun.findUniqueOrThrow({ where: { id: followed } });
        await appJobRunService.follow(appId, followed);
        const { followedUntil: after } = await db().appJobRun.findUniqueOrThrow({ where: { id: followed } });
        expect(after?.getTime()).toBeGreaterThan(before?.getTime() ?? Number.POSITIVE_INFINITY);

        await appJobRunService.sweep(new Date(Date.now() + 6 * 60_000));
        expect(await sentCancels()).toEqual([{ id: first.item.payload.id }]);
    });
});

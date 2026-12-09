import { protocolV1Fixture } from "@/__tests__/agent-protocol.utils";
import { startFakeAgent } from "@/__tests__/fake-agent.utils";
import { createPrismaTestContext, createTestProjectAndEnvironment } from "@/__tests__/prisma-test.utils";
import agentWorkService from "@/server/compute/agent-work.service";
import runtimeClient from "@/server/runtime/runtime-client";
import type { AgentContainerStatus, AgentRuntimeReport } from "@/shared/agent-protocol/v1/runtime";

/**
 * The FakeAgent against the real work, report and stream paths and PostgreSQL: two enrolled Servers with
 * sessions on the fake gateway, a document round-tripped to each (pushed by the worker's delivery, and pulled with its
 * result sent), `report.runtime` batches reordered and dropped, and runtime-client.ts's streams.
 */
describe("FakeAgent", () => {
    const ctx = createPrismaTestContext("fake-agent");
    const db = () => ctx.getDataAccess().client;
    let fake: Awaited<ReturnType<typeof startFakeAgent>> | undefined;

    beforeEach(() => {
        vi.stubEnv("BETTER_AUTH_SECRET", "fake-agent-integration-secret");
        vi.stubEnv("FP_PLATFORM_DOMAIN", "fastploy.test");
        vi.stubEnv("FP_AGENT_GATEWAY_KEY", "fake-agent-integration-gateway-key-00001");
    });
    afterEach(async () => {
        await fake?.close();
        vi.unstubAllEnvs();
    });

    it("enrolls two Servers and round-trips a document to each, pushed and pulled", async () => {
        fake = await startFakeAgent({ servers: 2 });
        const [pushed, pulled] = fake.servers as [(typeof fake.servers)[0], (typeof fake.servers)[0]];

        await agentWorkService.deliver(pushed.id);
        const document = pushed.latest("security.desired");
        expect(document?.revision).toEqual(expect.any(String));
        expect(await db().computeNode.findUniqueOrThrow({ where: { id: pushed.id } })).toMatchObject({
            securityAppliedRevision: document?.revision,
        });

        pulled.answer = () => ({ state: "RUNNING" });
        const work = await pulled.pull();
        const item = work.find(({ kind }) => kind === "security.desired");
        expect(item && pulled.documents("security.desired")).toEqual([item]);
        expect(pushed.received.every(({ id }) => id !== item?.id)).toBe(true);
        const sent = { workId: item?.id ?? "", attempt: 1, output: null, error: null };
        expect(await pulled.sendResult({ ...sent, state: "SUCCEEDED", data: { sshPasswordKept: true } })).toEqual({
            status: 200,
            body: { status: "recorded" },
        });
        expect(await db().computeNode.findUniqueOrThrow({ where: { id: pulled.id } })).toMatchObject({
            securityAppliedRevision: item?.revision,
        });
        // Delivered again, the journalled result answers it.
        await agentWorkService.deliver(pulled.id);
        expect(await db().agentWork.findUniqueOrThrow({ where: { id: item?.id } })).toMatchObject({
            state: "SUCCEEDED",
        });
    });

    it("keeps each Server's storage report and refuses an image name that is no file's", async () => {
        fake = await startFakeAgent({ servers: 2 });
        const [reporting, silent] = fake.servers as [(typeof fake.servers)[0], (typeof fake.servers)[0]];
        const report = protocolV1Fixture<{ volumes: { id: string }[] }>("report.storage.json");
        expect(await reporting.storageReport(report)).toEqual({ status: 200, body: { status: "recorded" } });
        const stored = await db().computeNode.findUniqueOrThrow({ where: { id: reporting.id } });
        expect(stored.storageReport).toEqual(report);
        expect(stored.storageReportedAt).toBeInstanceOf(Date);
        const escaping = { ...report, volumes: [{ ...report.volumes[0], id: "../etc" }] };
        expect((await silent.storageReport(escaping)).status).toBe(400);
        expect(await db().computeNode.findUniqueOrThrow({ where: { id: silent.id } })).toMatchObject({
            storageReport: null,
        });
    });

    it("scripts report.runtime batches through the real handler, reordered and dropped, and serves the streams", async () => {
        fake = await startFakeAgent({ servers: 1 });
        const [server] = fake.servers as [(typeof fake.servers)[0]];
        const compute = await db().compute.findUniqueOrThrow({ where: { id: fake.computeId } });
        const { project, environment } = await createTestProjectAndEnvironment(
            "fake-agent",
            compute.organizationId,
            compute.id,
        );
        const app = await db().app.create({
            data: { name: "web", projectId: project.id, environmentId: environment.id },
        });
        await db().replica.create({
            data: { id: "r-web", appId: app.id, environmentId: environment.id, serverId: server.id, phase: "PENDING" },
        });
        const [observed] = protocolV1Fixture<AgentRuntimeReport>("report.runtime.snapshot.json").containers;
        const container = (phase: AgentContainerStatus["phase"]): AgentContainerStatus => ({
            ...(observed as AgentContainerStatus),
            id: "r-web",
            app: app.id,
            environment: environment.id,
            phase,
        });
        const phase = async () => (await db().replica.findUniqueOrThrow({ where: { id: "r-web" } })).phase;

        // The first report of an epoch is refused; the snapshot that follows is taken.
        const pulling = server.journal.events([{ replica: "r-web", container: container("PULLING") }]);
        expect((await server.report(pulling)).status).toBe(409);
        expect(await server.report(server.journal.snapshot())).toEqual({
            status: 200,
            body: { sequence: 1, snapshot: false, lease: null },
        });
        expect(await phase()).toBe("PULLING");
        // Two batches sent out of order: the later one is a gap, then both apply in order.
        const starting = server.journal.events([{ replica: "r-web", container: container("STARTING") }]);
        const running = server.journal.events([{ replica: "r-web", container: container("RUNNING") }]);
        expect((await server.report(running)).status).toBe(409);
        expect((await server.report(starting)).status).toBe(200);
        expect((await server.report(running)).body).toEqual({ sequence: 3, snapshot: false, lease: null });
        expect(await phase()).toBe("RUNNING");
        // A dropped batch: the next one is a gap until a snapshot.
        server.journal.events([{ replica: "r-web", container: container("BACKOFF") }]);
        const failed = server.journal.events([{ replica: "r-web", container: container("FAILED") }]);
        expect((await server.report(failed)).status).toBe(409);
        expect((await server.report(server.journal.snapshot())).status).toBe(200);
        expect(await phase()).toBe("FAILED");

        server.streams.logs = () => [{ time: "2026-12-07T10:00:00Z", stream: "stdout", log: "listening" }];
        server.streams.exec = (_replica, request, output) => {
            output.stdout(request.command.join(" "));
            return { code: 0, signal: null, oomKilled: false, error: null };
        };
        const target = await runtimeClient.target("r-web");
        expect(await runtimeClient.logText(target, { tail: 10 })).toBe("2026-12-07T10:00:00Z listening\n");
        expect(await runtimeClient.runInContainer(target, ["echo", "hi"])).toMatchObject({
            stdout: "echo hi",
            failed: false,
        });
        expect(server.streamRequests.map(({ stream, query }) => [stream, query.get("environment")])).toEqual([
            ["logs", environment.id],
            ["exec", environment.id],
        ]);
    });
});

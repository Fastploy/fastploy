import { issueTestSetupCode, testServerIdentity } from "@/__tests__/agent-identity-test.utils";
import { protocolV1Fixture } from "@/__tests__/agent-protocol.utils";
import {
    createPrismaTestContext,
    createTestOrganizationAndCompute,
    createTestProjectAndEnvironment,
} from "@/__tests__/prisma-test.utils";
import { handleAgentV1Request } from "@/api/agent/v1";
import serverEnrollmentService from "@/server/compute/server-enrollment.service";
import { replicaSignal } from "@/server/signals/replica.signal";
import type { AgentContainerStatus, AgentRuntimeReport } from "@/shared/agent-protocol/v1/runtime";

/**
 * Events apply once and only after the stored sequence, 409 for a gap or another epoch, a snapshot marks the Replicas
 * it no longer holds LOST, a heartbeat whose digest differs asks for a snapshot, and two API instances race one Server.
 */
describe("report.runtime", () => {
    const ctx = createPrismaTestContext("runtime-report");
    const db = () => ctx.getDataAccess().client;
    const events = protocolV1Fixture<AgentRuntimeReport>("report.runtime.events.json");
    const snapshot = protocolV1Fixture<AgentRuntimeReport>("report.runtime.snapshot.json");
    const heartbeatFixture = protocolV1Fixture<AgentRuntimeReport>("report.runtime.heartbeat.json");
    /** The heartbeat fixture sent now: only a heartbeat at most 30 s old renews the lease. */
    const heartbeat = () => ({ ...heartbeatFixture, sentAt: new Date().toISOString() });
    /** A heartbeat's renewal: the Server's workloads revision, and the Cron job the fixture holds, adopted at epoch 3. */
    const renewal = {
        revision: expect.stringMatching(/^sha256:/),
        epochs: [{ workload: "cron:cmjob0000000000000backup", epoch: 3 }],
    };

    beforeEach(() => {
        vi.stubEnv("BETTER_AUTH_SECRET", "runtime-report-integration-secret");
        vi.stubEnv("FP_PLATFORM_DOMAIN", "fastploy.test");
    });
    afterEach(() => vi.unstubAllEnvs());

    /** An enrolled Server with an App whose Replicas are those the fixtures name, and one never reported. */
    async function serverWithReplicas() {
        const { compute } = await createTestOrganizationAndCompute("runtime");
        const identity = testServerIdentity();
        const { serverId } = await serverEnrollmentService.enroll(
            identity.enrollRequest(await issueTestSetupCode(compute.id)),
            { observedAddress: null },
        );
        // The fixtures' Agent applied the workloads document of generation 41, and its containers are in this subnet.
        await db().computeNode.update({
            where: { id: serverId },
            data: { protocolVersion: 1, status: "ACTIVE", workloadsGeneration: 41, containerSubnet: "10.42.4.0/23" },
        });
        const { project, environment } = await createTestProjectAndEnvironment(
            "runtime",
            compute.organizationId,
            compute.id,
        );
        const app = await db().app.create({
            data: { name: "web", projectId: project.id, environmentId: environment.id },
        });
        await db().appCronJob.create({
            data: {
                id: "cmjob0000000000000backup",
                appId: app.id,
                name: "backup",
                schedule: "0 3 * * *",
                command: "true",
            },
        });
        const replica = (id: string, phase: string) => ({
            id,
            appId: app.id,
            environmentId: environment.id,
            serverId,
            phase,
        });
        await db().replica.createMany({
            data: [
                replica("r-7f3k2m", "PULLING"),
                replica("r-q4w8zt", "RUNNING"),
                replica("r-old9x2", "RUNNING"),
                replica("r-pending", "PENDING"),
            ],
        });
        const post = async (report: unknown) => {
            const { request } = identity.signedRequest(serverId, "/v1/reports/runtime", {
                body: JSON.stringify(report),
            });
            const response = await handleAgentV1Request(request);
            return [response.status, await response.json()];
        };
        return { serverId, appId: app.id, post };
    }

    const phases = async (serverId: string) =>
        Object.fromEntries(
            (await db().replica.findMany({ where: { serverId }, select: { id: true, phase: true } })).map((row) => [
                row.id,
                row.phase,
            ]),
        );
    const reasons = async (replicaId: string) =>
        (await db().appEvent.findMany({ where: { replicaId }, orderBy: { at: "asc" } })).map((event) => event.reason);
    const cursor = (serverId: string) => db().serverEventCursor.findUniqueOrThrow({ where: { serverId } });
    /** A snapshot at `sequence` from before the events: the web Replica pulling, the others running. */
    const at = (sequence: number) => {
        const [web, api] = snapshot.containers as [AgentContainerStatus, AgentContainerStatus];
        const running = { ...api, phase: "RUNNING" as const, restarts: 4, lastExit: null, message: null };
        return {
            ...snapshot,
            sequence,
            containers: [
                { ...web, phase: "PULLING" as const, ready: false, readySince: null, ports: [], address: null },
                running,
                { ...running, id: "r-old9x2" },
            ],
        };
    };

    it("answers a first batch 409, takes the snapshot that follows, marking a vanished Replica LOST, then a heartbeat", async () => {
        const { serverId, post } = await serverWithReplicas();

        expect(await post(events)).toEqual([409, { error: expect.stringContaining("another epoch") }]);
        expect(await post(snapshot)).toEqual([200, { sequence: 44, snapshot: false, lease: null }]);
        expect(await phases(serverId)).toEqual({
            "r-7f3k2m": "RUNNING",
            "r-q4w8zt": "BACKOFF",
            "r-old9x2": "LOST",
            "r-pending": "PENDING",
        });
        expect(await reasons("r-old9x2")).toEqual(["LOST"]);
        const web = await db().replica.findUniqueOrThrow({ where: { id: "r-7f3k2m" } });
        expect(web).toMatchObject({
            ready: true,
            restarts: 2,
            ports: [80],
            address: "10.42.4.7",
            lastExitCode: 137,
            lastExitSignal: "SIGKILL",
            lastExitOomKilled: true,
            readySince: new Date("2026-12-04T10:00:04Z"),
            observedAt: new Date(snapshot.sentAt),
        });

        expect(await post(heartbeat())).toEqual([200, { sequence: 44, snapshot: false, lease: renewal }]);
        expect(await cursor(serverId)).toMatchObject({
            epoch: snapshot.epoch,
            sequence: BigInt(44),
            digest: snapshot.digest,
            snapshotWanted: false,
            workloadsRevision: "17",
            runtimeHealthy: true,
            heartbeatAt: expect.any(Date),
        });
    });

    it("applies events that follow the stored sequence once, and a batch sent again changes nothing", async () => {
        const { serverId, post } = await serverWithReplicas();
        expect(await post(at(40))).toEqual([200, { sequence: 40, snapshot: false, lease: null }]);
        const before = await db().appEvent.count();

        expect(await post(events)).toEqual([200, { sequence: 44, snapshot: false, lease: null }]);
        expect(await phases(serverId)).toMatchObject({
            "r-7f3k2m": "RUNNING",
            "r-q4w8zt": "BACKOFF",
            "r-old9x2": "STOPPED",
        });
        expect(await reasons("r-old9x2")).toEqual(["STOPPED"]);
        const backoff = await db().replica.findUniqueOrThrow({ where: { id: "r-q4w8zt" } });
        expect(backoff).toMatchObject({
            restarts: 5,
            lastExitCode: 1,
            message: "The container exited with code 1; it starts again in 2m40s.",
            observedAt: new Date("2026-12-04T10:01:00Z"),
        });
        const applied = await db().appEvent.count();
        expect(applied).toBeGreaterThan(before);

        expect(await post(events)).toEqual([200, { sequence: 44, snapshot: false, lease: null }]);
        expect(await db().appEvent.count()).toBe(applied);
        expect((await cursor(serverId)).sequence).toBe(BigInt(44));
    });

    it("answers 409 for a gap and for another epoch, and changes nothing", async () => {
        const { serverId, post } = await serverWithReplicas();
        await post(at(30));
        const rows = await phases(serverId);

        expect(await post(events)).toEqual([409, { error: expect.stringContaining("gap from 30") }]);
        const otherEpoch = { ...events, epoch: "0".repeat(32) };
        expect(await post(otherEpoch)).toEqual([409, { error: expect.stringContaining("another epoch") }]);
        expect(await post({ ...heartbeat(), epoch: "0".repeat(32) })).toEqual([409, expect.any(Object)]);
        expect(await phases(serverId)).toEqual(rows);
        expect((await cursor(serverId)).sequence).toBe(BigInt(30));
    });

    it("asks for a snapshot after a heartbeat whose digest differs at the stored sequence, until one arrives", async () => {
        const { serverId, post } = await serverWithReplicas();
        await post(snapshot);

        expect(await post({ ...heartbeat(), digest: "f".repeat(64) })).toEqual([
            200,
            { sequence: 44, snapshot: true, lease: renewal },
        ]);
        expect(await post(heartbeat())).toEqual([200, { sequence: 44, snapshot: true, lease: renewal }]);
        // A later sequence means events on their way: no digest to compare.
        expect((await cursor(serverId)).snapshotWanted).toBe(true);
        expect(await post(snapshot)).toEqual([200, { sequence: 44, snapshot: false, lease: null }]);
        expect(await post({ ...heartbeat(), sequence: 50, digest: "f".repeat(64) })).toEqual([
            200,
            { sequence: 44, snapshot: false, lease: renewal },
        ]);
    });

    it("lets the rollouts of a Server go on once its heartbeat names another document, and only then", async () => {
        const { serverId, post } = await serverWithReplicas();
        await post(at(heartbeatFixture.sequence));
        const signalled = vi.spyOn(replicaSignal, "publish").mockResolvedValue(undefined);
        const applied = (workloads: string) => post({ ...heartbeat(), revisions: { workloads } });

        await applied(`sha256:${"a".repeat(64)}`);
        expect(signalled).toHaveBeenCalledExactlyOnceWith({ serverId, replicaIds: [], complete: false });

        await applied(`sha256:${"a".repeat(64)}`);
        expect(signalled).toHaveBeenCalledTimes(1);
    });

    it("refuses events that are not consecutive up to the report's sequence", async () => {
        const { post } = await serverWithReplicas();
        await post(at(40));
        expect(await post({ ...events, sequence: 45 })).toEqual([
            400,
            { error: expect.stringContaining("consecutive") },
        ]);
        expect(await post({ ...events, events: [] })).toEqual([
            400,
            { error: expect.stringContaining("at least one") },
        ]);
        expect(await post({ ...heartbeat(), events: events.events })).toEqual([400, expect.any(Object)]);
        expect(await post({ ...heartbeat(), lease: null })).toEqual([400, { error: expect.stringContaining("lease") }]);
        expect(await post({ ...snapshot, lease: heartbeatFixture.lease })).toEqual([
            400,
            { error: expect.stringContaining("lease") },
        ]);
        expect(await post({ ...events, kind: "gossip" })).toEqual([400, { error: "The report is invalid." }]);
    });

    it("serializes two API instances that take the same batch: it applies once", async () => {
        const { post } = await serverWithReplicas();
        await post(at(40));

        const answers = await Promise.all([post(events), post(events)]);

        expect(answers).toEqual([
            [200, { sequence: 44, snapshot: false, lease: null }],
            [200, { sequence: 44, snapshot: false, lease: null }],
        ]);
        // Applied twice from the same rows, each event would be there twice.
        expect(await reasons("r-old9x2")).toEqual(["STOPPED"]);
        expect(await reasons("r-q4w8zt")).toEqual(["EXITED"]);
    });
});

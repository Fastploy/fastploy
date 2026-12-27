import { type FakeServer, startFakeAgent } from "@/__tests__/fake-agent.utils";
import { createPrismaTestContext } from "@/__tests__/prisma-test.utils";
import { cleanSecurityReport, securityReportAsJson } from "@/__tests__/server-security-test.utils";
import alertDetectionService from "@/server/alerts/alert-detection.service";
import agentWorkService from "@/server/compute/agent-work.service";
import maintenanceService from "@/server/compute/maintenance.service";
import serverBundleService from "@/server/compute/server-bundle.service";
import systemUpdateService from "@/server/compute/system-update.service";
import platformArtifactService from "@/server/platform/platform-artifact.service";
import { nodeWorkSignal } from "@/server/signals/node-work.signal";
import { closeListenConnection } from "@/server/signals/notify";
import type { AgentWorkItem } from "@/shared/agent-protocol/v1";

const OLD = "0.63.0";
const NEW = "0.64.0";
const BUNDLE_SHA = "c".repeat(64);
const target = { platformVersion: "0.70.1", agentVersion: NEW, bundleVersion: NEW, bundleSha256: BUNDLE_SHA };
const UPDATE_KINDS = ["update", "bundle.apply", "proxy.upgrade"] as const;
type Fake = Awaited<ReturnType<typeof startFakeAgent>>;
const SUITE_TIMEOUT_MS = 60_000;

/**
 * Fastploy OS updates against PostgreSQL and the FakeAgent: the worker's passes run each Compute's run, the fake Agents
 * answer the update, bundle.apply and proxy.upgrade items they are sent, and the run moves one drained Server at a
 * time, the canary Compute first.
 * Each pass syncs the Agent work of the Servers whose run it follows, which reads every work source of the Server:
 * about 50 syncs of 35 ms each for the canary test, 3 s idle and several times that with every core busy. Nothing
 * here waits on a clock, so the suite has its own timeout, well over that.
 */
describe("Fastploy OS updates", { timeout: SUITE_TIMEOUT_MS }, () => {
    const ctx = createPrismaTestContext("maintenance");
    const db = () => ctx.getDataAccess().client;
    const fakes: Fake[] = [];
    /** The running test's abort signal, and its passes still going: a test that timed out stops at its next step. */
    let signal: AbortSignal | undefined;
    const loops: Promise<unknown>[] = [];

    afterAll(() => closeListenConnection());
    beforeEach((context) => {
        signal = context.signal;
        vi.stubEnv("BETTER_AUTH_SECRET", "maintenance-integration-secret");
        vi.stubEnv("FP_PLATFORM_DOMAIN", "fastploy.test");
        vi.stubEnv("FP_AGENT_GATEWAY_KEY", "maintenance-integration-gateway-key-1");
        vi.spyOn(serverBundleService, "target").mockResolvedValue(target);
        vi.spyOn(serverBundleService, "desired").mockResolvedValue({ version: NEW, sha256: BUNDLE_SHA });
        vi.spyOn(serverBundleService, "payload").mockResolvedValue({
            version: NEW,
            release: "eyJ9",
            releaseSignature: "c2ln",
        });
        vi.spyOn(platformArtifactService, "readSignedRelease").mockResolvedValue({
            release: "eyJ9",
            releaseSignature: "c2ln",
        });
        vi.spyOn(platformArtifactService, "readArtifact").mockResolvedValue({
            artifact: {
                component: "compute",
                architecture: "amd64",
                version: NEW,
                sourceSha: "e".repeat(40),
                sha256: "d".repeat(64),
                size: 1024,
            },
            bytes: Buffer.alloc(0),
        });
    });
    afterEach(async () => {
        // A timed-out test's passes would go on into the next test, without its canary, and start runs on its Computes.
        await Promise.allSettled(loops.splice(0));
        for (const fake of fakes.splice(0)) await fake.close();
        vi.unstubAllEnvs();
        vi.restoreAllMocks();
    });

    /** A Compute of two Apps Servers running the previous Fastploy OS, whose Agents take every update they are sent. */
    async function compute(name: string) {
        const fake = await startFakeAgent({ servers: 2 });
        fakes.push(fake);
        await db().compute.update({ where: { id: fake.computeId }, data: { name, status: "READY" } });
        await db().computeNode.updateMany({
            where: { computeId: fake.computeId },
            data: { agentVersion: OLD, bundleVersion: OLD, bundleSha256: "a".repeat(64), architecture: "amd64" },
        });
        for (const server of fake.servers) server.answer = () => ({ state: "SUCCEEDED" });
        return fake;
    }

    type Timeline = { server: string; kind: string; drained: boolean; othersBusy: number }[];

    /**
     * Runs the worker's pass and the delivery to `servers`, by default every Server, until `done`; records, for each
     * update item a Server received, whether the Server was drained then and how many other Servers of its run were in
     * the middle of their step. With `signalled`, a Server gets its work only once it was told there is some.
     */
    function runUntil(
        done: () => Promise<boolean>,
        servers = fakes.flatMap((fake) => fake.servers),
        { signalled }: { signalled?: Set<string> } = {},
    ) {
        const loop = passes(done, servers, signalled);
        loops.push(loop);
        return loop;
    }

    async function passes(done: () => Promise<boolean>, servers: FakeServer[], signalled?: Set<string>) {
        const timeline: Timeline = [];
        for (let pass = 0; pass < 40; pass++) {
            signal?.throwIfAborted();
            await maintenanceService.advance();
            for (const server of servers) {
                signal?.throwIfAborted();
                if (signalled && !signalled.delete(server.id)) continue;
                const before = server.received.length;
                await agentWorkService.deliver(server.id);
                for (const item of server.received.slice(before)) await record(timeline, server, item);
            }
            if (await done()) return timeline;
        }
        throw new Error("The runs did not end within 40 passes.");
    }

    async function record(timeline: Timeline, server: FakeServer, item: AgentWorkItem) {
        if (!(UPDATE_KINDS as readonly string[]).includes(item.kind)) return;
        const node = await db().computeNode.findUniqueOrThrow({ where: { id: server.id } });
        const othersBusy = await db().maintenanceStep.count({
            where: {
                nodeId: { not: server.id },
                state: { in: ["DRAINING", "UPDATING"] },
                node: { computeId: node.computeId },
            },
        });
        timeline.push({ server: server.id, kind: item.kind, drained: node.drainingSince !== null, othersBusy });
    }

    const runOf = (computeId: string) =>
        db().maintenanceRun.findFirst({ where: { computeId }, include: { steps: true } });
    const ended = (computeId: string) => async () =>
        ["COMPLETED", "FAILED"].includes((await runOf(computeId))?.state ?? "");

    it("tells a Server of each update it is to take, so none waits for its Agent's next pull", async () => {
        const signalled = new Set<string>();
        vi.spyOn(nodeWorkSignal, "publish").mockImplementation(async ({ nodeId }) => {
            signalled.add(nodeId);
        });
        const fake = await compute("Woken");

        await runUntil(ended(fake.computeId), fake.servers, { signalled });

        expect((await runOf(fake.computeId))?.state).toBe("COMPLETED");
    });

    it("updates one drained Server at a time: its Agent, then its runtime, then its proxy", async () => {
        const fake = await compute("Loads");
        const [first, second] = fake.servers;
        if (!first || !second) throw new Error("Two Servers expected.");

        const timeline = await runUntil(ended(fake.computeId));

        expect(await runOf(fake.computeId)).toMatchObject({ state: "COMPLETED", bundleVersion: NEW, canary: false });
        // Each Server took its Agent, its runtime and its proxy in turn, drained, while the other one waited.
        expect(timeline.map(({ server, kind }) => [server, kind])).toEqual([
            [first.id, "update"],
            [first.id, "bundle.apply"],
            [first.id, "proxy.upgrade"],
            [second.id, "update"],
            [second.id, "bundle.apply"],
            [second.id, "proxy.upgrade"],
        ]);
        expect(timeline.every(({ drained, othersBusy }) => drained && othersBusy === 0)).toBe(true);
        expect(first.operations("proxy.upgrade")[0]?.payload).toEqual({ version: NEW });
        // Both Servers run the new Fastploy OS and take Apps again.
        const nodes = await db().computeNode.findMany({ where: { computeId: fake.computeId } });
        for (const node of nodes) {
            expect(node).toMatchObject({
                agentVersion: NEW,
                bundleVersion: NEW,
                bundleSha256: BUNDLE_SHA,
                drainingSince: null,
                schedulable: true,
            });
        }
        // Done, the next pass starts nothing again.
        await maintenanceService.advance();
        expect(await db().maintenanceRun.count({ where: { computeId: fake.computeId } })).toBe(1);
    });

    it("puts a Server whose runtime fails back on Apps and stops the run with the Agent's reason", async () => {
        const fake = await compute("Loads");
        const [first, second] = fake.servers;
        if (!first || !second) throw new Error("Two Servers expected.");
        const reason = `the Server bundle ${NEW} is installed, but its runtime is not: the runtime check failed, so the Server bundle ${OLD} was restored`;
        first.answer = (item) =>
            item.kind === "bundle.apply" ? { state: "FAILED", error: reason } : { state: "SUCCEEDED" };

        await runUntil(ended(fake.computeId));

        const run = await runOf(fake.computeId);
        const firstNode = await db().computeNode.findUniqueOrThrow({ where: { id: first.id } });
        expect(run).toMatchObject({ state: "FAILED", lastError: `${firstNode.name}: ${reason}` });
        expect(run?.steps.find(({ nodeId }) => nodeId === first.id)).toMatchObject({
            state: "FAILED",
            component: "RUNTIME",
            error: reason,
            drained: false,
        });
        // The Server takes Apps again on what it ran before; its proxy was not touched, the next Server not started.
        expect(firstNode).toMatchObject({ bundleVersion: OLD, drainingSince: null, schedulable: true });
        expect(first.operations("proxy.upgrade")).toEqual([]);
        expect(run?.steps.find(({ nodeId }) => nodeId === second.id)).toMatchObject({ state: "PENDING" });
        expect(second.received.filter(({ kind }) => (UPDATE_KINDS as readonly string[]).includes(kind))).toEqual([]);
        // Outside a step, no Server is sent the newer bundle.
        await maintenanceService.advance();
        await agentWorkService.deliver(second.id);
        expect(second.received.some(({ kind }) => kind === "bundle.apply")).toBe(false);
    });

    it("tries a failed run again by itself, later each time, from the Server that failed, with an Alert until it works", async () => {
        const fake = await compute("Loads");
        const [first, second] = fake.servers;
        if (!first || !second) throw new Error("Two Servers expected.");
        second.answer = (item) =>
            item.kind === "update" ? { state: "ROLLED_BACK", error: "it did not confirm" } : { state: "SUCCEEDED" };
        const minutesAfter = async (minutes: number) => {
            const run = await db().maintenanceRun.findFirstOrThrow({ where: { computeId: fake.computeId } });
            return new Date((run.finishedAt?.getTime() ?? 0) + minutes * 60_000);
        };
        const openAlerts = async () => {
            await alertDetectionService.checkFastployUpdates();
            return db().alert.findMany({
                where: { kind: "FASTPLOY_UPDATE_FAILED", computeId: fake.computeId, resolvedAt: null },
                select: { detail: true },
            });
        };
        await runUntil(ended(fake.computeId));
        expect(await openAlerts()).toEqual([]);

        await maintenanceService.advance(await minutesAfter(29));
        expect(await runOf(fake.computeId)).toMatchObject({ state: "FAILED", attempts: 1 });
        await maintenanceService.advance(await minutesAfter(31));
        expect(await runOf(fake.computeId)).toMatchObject({ state: "RUNNING", attempts: 2 });
        await runUntil(ended(fake.computeId));
        expect(second.operations("update")).toHaveLength(2);
        expect(await openAlerts()).toEqual([
            { detail: expect.stringMatching(/tries again by itself\.\n.*it did not confirm/) },
        ]);

        await maintenanceService.advance(await minutesAfter(60));
        expect(await runOf(fake.computeId)).toMatchObject({ state: "FAILED", attempts: 2 });
        second.answer = () => ({ state: "SUCCEEDED" });
        await maintenanceService.advance(await minutesAfter(121));
        await runUntil(ended(fake.computeId));
        expect(await runOf(fake.computeId)).toMatchObject({ state: "COMPLETED", attempts: 3 });
        expect(first.operations("update")).toHaveLength(1);
        expect(await openAlerts()).toEqual([]);
    });

    it("updates the canary Compute first; the fleet follows once it completed, and never after it failed", async () => {
        const canary = await compute("Canary");
        const fleet = await compute("Fleet");
        vi.stubEnv("FP_CANARY_COMPUTE_ID", canary.computeId);

        await maintenanceService.advance();
        expect(await runOf(canary.computeId)).toMatchObject({ state: "RUNNING", canary: true });
        expect(await runOf(fleet.computeId)).toBeNull();
        expect((await maintenanceService.getView()).fleetWaitingFor).toBe(
            `The canary Compute Canary updates to ${NEW} first.`,
        );

        await runUntil(ended(canary.computeId), canary.servers);
        expect(await runOf(canary.computeId)).toMatchObject({ state: "COMPLETED" });
        // The fleet Compute's Servers had nothing to take while the canary ran.
        for (const server of fleet.servers) await agentWorkService.deliver(server.id);
        expect(fleet.servers.flatMap(({ received }) => received).some(({ kind }) => kind === "update")).toBe(false);

        await runUntil(ended(fleet.computeId), fleet.servers);
        expect(await runOf(fleet.computeId)).toMatchObject({ state: "COMPLETED", canary: false });
        const view = await maintenanceService.getView();
        expect(view.fleetWaitingFor).toBeNull();
        expect(view.runs.map(({ computeName, state }) => [computeName, state])).toEqual([
            ["Fleet", "COMPLETED"],
            ["Canary", "COMPLETED"],
        ]);
    });

    it("holds the fleet when the canary's Agent update rolls back", async () => {
        const canary = await compute("Canary");
        const fleet = await compute("Fleet");
        vi.stubEnv("FP_CANARY_COMPUTE_ID", canary.computeId);
        const [first] = canary.servers;
        if (!first) throw new Error("A Server expected.");
        first.answer = (item) =>
            item.kind === "update"
                ? { state: "ROLLED_BACK", error: `the Agent ${NEW} did not confirm within 90s` }
                : { state: "SUCCEEDED" };

        await runUntil(ended(canary.computeId));
        await maintenanceService.advance();

        const firstNode = await db().computeNode.findUniqueOrThrow({ where: { id: first.id } });
        expect(await runOf(canary.computeId)).toMatchObject({
            state: "FAILED",
            lastError: `${firstNode.name}: The Agent ${NEW} did not take over: the Agent ${NEW} did not confirm within 90s`,
        });
        expect(firstNode).toMatchObject({ agentVersion: OLD, drainingSince: null, schedulable: true });
        expect(await runOf(fleet.computeId)).toBeNull();
        expect((await maintenanceService.getView()).fleetWaitingFor).toBe(
            `The canary Compute Canary failed to update to ${NEW}.`,
        );
    });

    describe("the runtime check after a System update restart", () => {
        /** A Server restarted into a new kernel whose runtime answers: its restart step checks it now. */
        async function restarted() {
            const fake = await startFakeAgent({ servers: 1 });
            fakes.push(fake);
            const [server] = fake.servers;
            if (!server) throw new Error("A Server expected.");
            const facts = cleanSecurityReport();
            facts.kernel = { ...facts.kernel, running: "7.0.0-44-generic", newestInstalled: "7.0.0-44-generic" };
            await db().computeNode.update({
                where: { id: server.id },
                data: {
                    agentVersion: NEW,
                    lastSeenAt: new Date(),
                    securityReport: {
                        create: { facts: securityReportAsJson(facts), collectedAt: new Date(), receivedAt: new Date() },
                    },
                },
            });
            const checkingSince = new Date(Date.now() - 30_000);
            await db().serverEventCursor.upsert({
                where: { serverId: server.id },
                create: {
                    serverId: server.id,
                    epoch: "e",
                    sequence: BigInt(1),
                    heartbeatAt: new Date(),
                    runtimeHealthy: true,
                },
                update: { heartbeatAt: new Date(), runtimeHealthy: true },
            });
            const run = await db().systemUpdateRun.create({
                data: {
                    computeId: fake.computeId,
                    trigger: "MANUAL",
                    requestedByEmail: "owner@example.com",
                    steps: {
                        create: {
                            nodeId: server.id,
                            position: 0,
                            action: "RESTART",
                            state: "CHECKING",
                            kernelBefore: "7.0.0-38-generic",
                            kernelTarget: "7.0.0-44-generic",
                            phaseStartedAt: checkingSince,
                        },
                    },
                },
                include: { steps: true },
            });
            return { server, step: () => db().systemUpdateStep.findFirstOrThrow({ where: { runId: run.id } }) };
        }

        it("goes back to the earlier kernel when a container cannot drop to an unprivileged user", async () => {
            const { server, step } = await restarted();
            const reason = "the runtime check failed: a container could not drop to an unprivileged user";
            server.answer = (item) => (item.kind === "runtime.check" ? { state: "FAILED", error: reason } : 202);

            // The runtime answers, yet the Server waits for its Agent's check before it takes Apps.
            await systemUpdateService.advanceRuns();
            expect(await step()).toMatchObject({ state: "CHECKING" });
            await agentWorkService.deliver(server.id);
            expect(server.operations("runtime.check")).toHaveLength(1);
            await systemUpdateService.advanceRuns();

            expect(await step()).toMatchObject({
                state: "RUNNING",
                rollbackReason: `Kernel 7.0.0-44-generic failed Fastploy's check after the restart. Fastploy's runtime check failed on the restarted Server: ${reason}`,
            });
            expect(await systemUpdateService.operationFor(server.id)).toMatchObject({
                action: "RESTART",
                kernel: "7.0.0-38-generic",
            });
        });

        it("keeps the new kernel once the check passed", async () => {
            const { server, step } = await restarted();
            server.answer = (item) => (item.kind === "runtime.check" ? { state: "SUCCEEDED" } : 202);

            await agentWorkService.deliver(server.id);
            await systemUpdateService.advanceRuns();

            expect(server.operations("runtime.check")).toHaveLength(1);
            expect(await step()).toMatchObject({ state: "COMMITTING", runtimeCheckError: null });
        });
    });
});

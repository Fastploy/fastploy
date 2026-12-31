import http from "node:http";
import type { AddressInfo } from "node:net";
import { issueTestSetupCode, testServerIdentity } from "@/__tests__/agent-identity-test.utils";
import { createPrismaTestContext, createTestOrganizationAndCompute } from "@/__tests__/prisma-test.utils";
import dataAccess from "@/server/adapters/db.client";
import agentWorkService from "@/server/compute/agent-work.service";
import { sourceOf } from "@/server/compute/agent-work-sources";
import securityPolicyService from "@/server/compute/security-policy.service";
import serverBundleService from "@/server/compute/server-bundle.service";
import serverEnrollmentService from "@/server/compute/server-enrollment.service";
import { nodeWorkSignal } from "@/server/signals/node-work.signal";
import { required } from "@/shared/utils/required.utils";

// The control plane's own address, which the lockdown exempts, comes from the network; here it is fixed.
vi.mock("@/server/utils/cloudflare-ips.utils", async (importOriginal) => ({
    ...(await importOriginal<object>()),
    controlPlaneAddress: () => "203.0.113.200",
}));

const GATEWAY_KEY = "agent-work-integration-gateway-key-000001";
const EVERYTHING = ["cleanup", "kernel.choice", "security.blocking", "security.keyRemoval", "security.report"];
const FINGERPRINT = `SHA256:${"a".repeat(43)}`;

/**
 * A stand-in for a gateway's internal API: it answers POST /server/{id}/agent/v1/work as the Agent's journal does,
 * RUNNING for an item it has not seen and the journalled state for one it has, and records what it was sent.
 */
async function startGateway() {
    const journal = new Map<string, { state: string; attempt: number; data: unknown }>();
    const sent: { path: string; item: { id: string; kind: string } }[] = [];
    /** Items answered with this status instead, as an Agent that refuses them or a gateway without the session. */
    const answers = new Map<string, number>();
    const server = http.createServer((request, response) => {
        let body = "";
        request.on("data", (chunk) => {
            body += chunk;
        });
        request.on("end", () => {
            if (request.headers.authorization !== `Bearer ${GATEWAY_KEY}`) {
                response.writeHead(401).end();
                return;
            }
            const item = JSON.parse(body) as { id: string; kind: string };
            sent.push({ path: request.url ?? "", item });
            const status = answers.get(item.id);
            if (status) {
                response.writeHead(status, { "content-type": "application/json" }).end('{"error":"x"}');
                return;
            }
            const entry = journal.get(item.id) ?? { state: "RUNNING", attempt: 1, data: null };
            journal.set(item.id, entry);
            response
                .writeHead(202, { "content-type": "application/json" })
                .end(JSON.stringify({ workId: item.id, ...entry, output: null, error: null }));
        });
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const { port } = server.address() as AddressInfo;
    return {
        url: `http://127.0.0.1:${port}`,
        journal,
        sent,
        answers,
        close: () => new Promise((resolve) => server.close(resolve)),
    };
}

/**
 * Work against PostgreSQL: items made once from each source, results applied to their source once, the capability gate
 * with its reason on the source, delivery through the gateway, a Server back after an hour, and items no Agent took.
 */
describe("Agent work", () => {
    const ctx = createPrismaTestContext("agent-work");
    const db = () => ctx.getDataAccess().client;
    let gateway: Awaited<ReturnType<typeof startGateway>>;

    beforeAll(async () => {
        gateway = await startGateway();
    });
    afterAll(async () => {
        await gateway.close();
    });
    beforeEach(() => {
        process.env.BETTER_AUTH_SECRET = "agent-work-integration-secret";
        process.env.FP_PLATFORM_DOMAIN = "fastploy.test";
        process.env.FP_AGENT_GATEWAY_KEY = GATEWAY_KEY;
        gateway.journal.clear();
        gateway.sent.length = 0;
        gateway.answers.clear();
        agentWorkService.redeliverAfterMs = [];
    });

    /** An enrolled Server whose last session named these capabilities. */
    async function enrolledServer(capabilities = EVERYTHING) {
        const { compute } = await createTestOrganizationAndCompute("work");
        const identity = testServerIdentity();
        const answer = await serverEnrollmentService.enroll(
            identity.enrollRequest(await issueTestSetupCode(compute.id)),
            { observedAddress: null },
        );
        await db().computeNode.update({
            where: { id: answer.serverId },
            data: { capabilities, protocolVersion: 1, status: "ACTIVE" },
        });
        // Its last session ended: the API knows its capabilities from that session's hello.
        await db().agentSession.create({
            data: {
                id: crypto.randomUUID(),
                serverId: answer.serverId,
                gatewayInstance: "11111111-1111-4111-8111-111111111111",
                gatewayUrl: gateway.url,
                protocol: 1,
                capabilities,
                agentVersion: "0.62.0",
                connectedAt: new Date(),
                renewedAt: new Date(),
                closedAt: new Date(),
                closeReason: "disconnected",
            },
        });
        const server = await db().computeNode.findUniqueOrThrow({
            where: { id: answer.serverId },
            select: { id: true, name: true, computeId: true },
        });
        return server;
    }

    async function requestKeyRemoval(nodeId: string) {
        return db().sshKeyRemoval.create({
            data: { nodeId, account: "root", fingerprint: FINGERPRINT, requestedByEmail: "owner@fastploy.test" },
        });
    }

    const isLockdown = ({ kind }: { kind: string }) => kind === "security.desired";
    const kinds = (items: { kind: string }[]) => items.map(({ kind }) => kind).sort();
    const result = (workId: string, state: string, data: unknown = null, attempt = 1) =>
        ({ workId, attempt, state, output: null, error: null, data }) as Parameters<typeof agentWorkService.record>[1];

    it("makes each source's item once and lists it until it has a final result", async () => {
        const server = await enrolledServer();
        await db().computeNode.update({ where: { id: server.id }, data: { securityCheckRequestedAt: new Date() } });
        await requestKeyRemoval(server.id);
        const first = await agentWorkService.pending(server.id);
        expect(kinds(first)).toEqual(["security.desired", "security.keyRemoval", "security.report"]);
        const again = await agentWorkService.pending(server.id);
        expect(again.map(({ id }) => id).sort()).toEqual(first.map(({ id }) => id).sort());
        expect(await db().agentWork.count({ where: { serverId: server.id } })).toBe(3);

        const removal = first.find(({ kind }) => kind === "security.keyRemoval");
        expect(await agentWorkService.record(server.id, result(removal?.id ?? "", "RUNNING"))).toBe("recorded");
        expect(kinds(await agentWorkService.pending(server.id))).toContain("security.keyRemoval");
        await agentWorkService.record(server.id, result(removal?.id ?? "", "SUCCEEDED", { removed: 1 }));
        expect(kinds(await agentWorkService.pending(server.id))).toEqual(["security.desired", "security.report"]);
    });

    it("applies a result to its source once, however often and wherever it arrives", async () => {
        const server = await enrolledServer();
        const removal = await requestKeyRemoval(server.id);
        const [item] = await agentWorkService
            .pending(server.id)
            .then((items) => items.filter(({ kind }) => kind === "security.keyRemoval"));
        const succeeded = result(item?.id ?? "", "SUCCEEDED", { removed: 2 });
        // Two API instances take the same result at once, and the Agent sends it once more after a lost answer.
        const outcomes = await Promise.all([
            agentWorkService.record(server.id, succeeded),
            agentWorkService.record(server.id, succeeded),
        ]);
        outcomes.push(await agentWorkService.record(server.id, succeeded));
        expect(outcomes).toEqual(["recorded", "recorded", "recorded"]);
        expect(await db().sshKeyRemoval.findUniqueOrThrow({ where: { id: removal.id } })).toMatchObject({
            state: "SUCCEEDED",
            removed: 2,
        });
        expect(
            await db().securityActivity.count({ where: { nodeId: server.id, action: "server.ssh_key.removed" } }),
        ).toBe(1);
        // A later failure of the same item changes nothing: the first final state stands.
        await agentWorkService.record(server.id, result(item?.id ?? "", "FAILED", null, 2));
        expect(await db().agentWork.findUniqueOrThrow({ where: { id: item?.id } })).toMatchObject({
            state: "SUCCEEDED",
            attempt: 1,
        });
    });

    it("refuses a result for an item the Server does not have, or with data of another kind", async () => {
        const server = await enrolledServer();
        const other = await enrolledServer();
        await requestKeyRemoval(server.id);
        const [item] = (await agentWorkService.pending(server.id)).filter(({ kind }) => kind === "security.keyRemoval");
        expect(await agentWorkService.record(other.id, result(item?.id ?? "", "SUCCEEDED", { removed: 1 }))).toBe(
            "unknown",
        );
        expect(
            await agentWorkService.record(server.id, result("0a1b2c3d-0099-4000-8000-000000000099", "SUCCEEDED")),
        ).toBe("unknown");
        expect(
            await agentWorkService.record(server.id, result(item?.id ?? "", "SUCCEEDED", { sshPasswordKept: true })),
        ).toBe("invalid");
    });

    it("refuses work a Server's Agent cannot do, and shows why on the work's source", async () => {
        const server = await enrolledServer(["security.report"]);
        const removal = await requestKeyRemoval(server.id);
        expect(kinds(await agentWorkService.pending(server.id))).toEqual(["security.desired"]);
        const refusal = (capability: string) =>
            `This Server's Agent cannot do this: it lacks the "${capability}" capability. Update the Agent on this Server, then try again.`;
        expect(await db().sshKeyRemoval.findUniqueOrThrow({ where: { id: removal.id } })).toMatchObject({
            state: "FAILED",
            error: refusal("security.keyRemoval"),
        });
        expect(
            await db().agentWork.findMany({
                where: { serverId: server.id, state: "FAILED" },
                select: { kind: true, error: true, sentAt: true },
                orderBy: { kind: "asc" },
            }),
        ).toEqual([{ kind: "security.keyRemoval", error: refusal("security.keyRemoval"), sentAt: null }]);
        // A lockdown that blocks addresses needs security.blocking; the reason stays on the Security tab.
        await db().computeBlockedAddress.create({ data: { computeId: server.computeId, address: "198.51.100.7" } });
        expect(await agentWorkService.pending(server.id)).toEqual([]);
        expect(await db().computeNode.findUniqueOrThrow({ where: { id: server.id } })).toMatchObject({
            securityApplyError: refusal("security.blocking"),
        });
    });

    it("sends a Server back after an hour every item still pending", async () => {
        const server = await enrolledServer();
        const anHourAgo = new Date(Date.now() - 3_600_000);
        await db().computeNode.update({ where: { id: server.id }, data: { securityCheckRequestedAt: anHourAgo } });
        const run = await db().systemUpdateRun.create({ data: { computeId: server.computeId, trigger: "MANUAL" } });
        await db().systemUpdateStep.create({
            data: { runId: run.id, nodeId: server.id, position: 0, action: "UPDATE_SECURITY", state: "RUNNING" },
        });
        // Made while it was away, with no session to send them through.
        await agentWorkService.deliver(server.id);
        expect(gateway.sent).toEqual([]);
        await db().agentWork.updateMany({ where: { serverId: server.id }, data: { createdAt: anHourAgo } });
        await agentWorkService.reconcile(new Date());
        // Its Agent asks after its welcome.
        expect(kinds(await agentWorkService.pending(server.id))).toEqual([
            "security.desired",
            "security.operation",
            "security.report",
        ]);
    });

    it("sends pending work through the Server's session and records the Agent's journalled state", async () => {
        const server = await enrolledServer();
        await db().agentSession.create({
            data: {
                id: "0a1b2c3d-0098-4000-8000-000000000098",
                serverId: server.id,
                gatewayInstance: "11111111-1111-4111-8111-111111111111",
                gatewayUrl: gateway.url,
                protocol: 1,
                capabilities: EVERYTHING,
                agentVersion: "0.62.0",
                connectedAt: new Date(),
                renewedAt: new Date(),
            },
        });
        await requestKeyRemoval(server.id);
        await agentWorkService.deliver(server.id);
        expect(gateway.sent.map(({ path, item }) => [path, item.kind]).sort()).toEqual([
            [`/server/${server.id}/agent/v1/work`, "security.desired"],
            [`/server/${server.id}/agent/v1/work`, "security.keyRemoval"],
        ]);
        const removal = gateway.sent.find(({ item }) => item.kind === "security.keyRemoval")?.item.id ?? "";
        expect(await db().agentWork.findUniqueOrThrow({ where: { id: removal } })).toMatchObject({
            state: "RUNNING",
            attempt: 1,
        });
        // The Agent finished it, but its result was lost: the next delivery hears it from the journal, once.
        gateway.journal.set(removal, { state: "SUCCEEDED", attempt: 1, data: { removed: 1 } });
        await agentWorkService.deliver(server.id);
        await agentWorkService.deliver(server.id);
        expect(await db().agentWork.findUniqueOrThrow({ where: { id: removal } })).toMatchObject({
            state: "SUCCEEDED",
        });
        expect(
            await db().securityActivity.count({ where: { nodeId: server.id, action: "server.ssh_key.removed" } }),
        ).toBe(1);
        expect(gateway.sent.filter(({ item }) => item.id === removal)).toHaveLength(2);
    });

    it("retires a revision the lockdown left, and makes a new item for a revision it returns to", async () => {
        const server = await enrolledServer();
        const standard = required((await agentWorkService.pending(server.id))[0]);
        await securityPolicyService.setLockdown(server.computeId, "STRICT");
        const strict = required((await agentWorkService.pending(server.id))[0]);
        expect(standard.revision).toBeTruthy();
        expect(strict.revision).toBeTruthy();
        expect(strict.revision).not.toBe(standard.revision);
        expect(await db().agentWork.findUniqueOrThrow({ where: { id: standard.id } })).toMatchObject({
            state: "PENDING",
            finishedAt: expect.any(Date),
        });
        await agentWorkService.record(server.id, result(strict.id, "SUCCEEDED", { sshPasswordKept: false }));
        expect(await db().computeNode.findUniqueOrThrow({ where: { id: server.id } })).toMatchObject({
            securityAppliedRevision: strict.revision,
            securityApplyError: null,
        });
        // The report the applied lockdown asks for, and the earlier revision again, as a new item.
        await securityPolicyService.setLockdown(server.computeId, "STANDARD");
        const back = required(
            (await agentWorkService.pending(server.id)).find(({ kind }) => kind === "security.desired"),
        );
        expect(back.revision).toBe(standard.revision);
        expect(back.id).not.toBe(standard.id);
        expect(await db().agentWork.findUniqueOrThrow({ where: { id: back.id } })).toMatchObject({
            source: `${standard.revision}#1`,
        });
    });

    it("sends the revision a Server applied again when the one sent since was replaced before its answer", async () => {
        const server = await enrolledServer();
        const lockdown = async () => (await agentWorkService.pending(server.id)).filter(isLockdown);
        const standard = required((await lockdown())[0]);
        await agentWorkService.record(server.id, result(standard.id, "SUCCEEDED", { sshPasswordKept: false }));
        expect(await lockdown()).toEqual([]);

        // The Agent takes the strict one, and before it answers the lockdown goes back.
        await securityPolicyService.setLockdown(server.computeId, "STRICT");
        const strict = required((await lockdown())[0]);
        await agentWorkService.record(server.id, result(strict.id, "RUNNING"));
        await securityPolicyService.setLockdown(server.computeId, "STANDARD");
        const [back] = await lockdown();
        expect(back?.revision).toBe(standard.revision);
        expect((await db().computeNode.findUniqueOrThrow({ where: { id: server.id } })).securityAppliedRevision).toBe(
            "lost",
        );

        // Its late answer changes nothing, and the document stays wanted until the Server answers for it.
        await agentWorkService.record(server.id, result(strict.id, "SUCCEEDED", { sshPasswordKept: false }));
        expect((await lockdown()).map(({ id }) => id)).toEqual([back?.id]);
        await agentWorkService.record(server.id, result(back?.id ?? "", "SUCCEEDED", { sshPasswordKept: false }));
        expect(await lockdown()).toEqual([]);
        expect((await db().computeNode.findUniqueOrThrow({ where: { id: server.id } })).securityAppliedRevision).toBe(
            standard.revision,
        );
    });

    it("does not send work again whose result arrives while the Server's work is read", async () => {
        const server = await enrolledServer();
        const lockdown = required((await agentWorkService.pending(server.id)).find(isLockdown));
        const read = securityPolicyService.desiredStateFor.bind(securityPolicyService);
        const reading = vi.spyOn(securityPolicyService, "desiredStateFor").mockImplementationOnce(async (serverId) => {
            const desired = await read(serverId);
            await agentWorkService.record(server.id, result(lockdown.id, "SUCCEEDED", { sshPasswordKept: false }));
            return desired;
        });
        onTestFinished(() => reading.mockRestore());

        expect((await agentWorkService.pending(server.id)).filter(isLockdown)).toEqual([]);
    });

    it("looks again at what a Server should hold once it answered for a document", async () => {
        const server = await enrolledServer();
        const signalled = vi.spyOn(nodeWorkSignal, "publish").mockResolvedValue();
        onTestFinished(() => signalled.mockRestore());
        const item = required((await agentWorkService.pending(server.id)).find(isLockdown));
        await agentWorkService.record(server.id, result(item.id, "RUNNING"));
        expect(signalled).not.toHaveBeenCalled();
        await agentWorkService.record(server.id, result(item.id, "SUCCEEDED", { sshPasswordKept: false }));
        expect(signalled).toHaveBeenCalledWith({ nodeId: server.id, kinds: ["security.desired"] });
    });

    it("makes only the kinds a wake-up names, and everything when one asked for meanwhile names none", async () => {
        const server = await enrolledServer();
        const made = async () =>
            (await db().agentWork.findMany({ where: { serverId: server.id }, select: { kind: true } })).map(
                ({ kind }) => kind,
            );
        await requestKeyRemoval(server.id);
        await agentWorkService.deliver(server.id, { kinds: ["security.keyRemoval"] });
        expect(await made()).toEqual(["security.keyRemoval"]);

        await Promise.all([
            agentWorkService.deliver(server.id, { kinds: ["security.keyRemoval"] }),
            agentWorkService.deliver(server.id),
            agentWorkService.deliver(server.id, { kinds: ["net.config"] }),
        ]);
        expect((await made()).toSorted()).toEqual(["security.desired", "security.keyRemoval"]);
    });

    it("sends a Server bundle again ten minutes after the Server could not install it, or lost it", async () => {
        const server = await enrolledServer([...EVERYTHING, "bundle"]);
        const sha256 = "d".repeat(64);
        const desired = vi.spyOn(serverBundleService, "desired").mockResolvedValue({ version: "0.63.0", sha256 });
        const payload = vi
            .spyOn(serverBundleService, "payload")
            .mockResolvedValue({ version: "0.63.0", release: "eyJ9", releaseSignature: "c2ln" });
        onTestFinished(() => {
            desired.mockRestore();
            payload.mockRestore();
        });
        const bundleItems = async () =>
            (await agentWorkService.pending(server.id)).filter(({ kind }) => kind === "bundle.apply");
        const finishedAgo = (id: string, minutes: number) =>
            db().agentWork.update({ where: { id }, data: { finishedAt: new Date(Date.now() - minutes * 60_000) } });

        const [first] = await bundleItems();
        assert.isDefined(first);
        const unsynced = { ...result(first.id, "FAILED"), error: "this Server's clock is not synchronized" };
        await agentWorkService.record(server.id, unsynced);
        // Not on the next sync: the Server is not sent the same failure every 5 minutes.
        expect(await bundleItems()).toEqual([]);
        await finishedAgo(first.id, 9);
        expect(await bundleItems()).toEqual([]);
        await finishedAgo(first.id, 11);
        const second = required((await bundleItems())[0]);
        expect(second.id).not.toBe(first.id);
        expect(await db().agentWork.findUniqueOrThrow({ where: { id: second.id } })).toMatchObject({
            source: `${sha256}#1`,
            revision: "0.63.0",
        });

        await agentWorkService.record(server.id, result(second.id, "SUCCEEDED"));
        expect(await db().computeNode.findUniqueOrThrow({ where: { id: server.id } })).toMatchObject({
            bundleVersion: "0.63.0",
            bundleSha256: sha256,
        });
        await finishedAgo(second.id, 60);
        expect(await bundleItems()).toEqual([]);
        // The Server lost its bundle (its session's hello names none): it is sent the bundle once more.
        await db().computeNode.update({ where: { id: server.id }, data: { bundleVersion: null, bundleSha256: null } });
        const third = required((await bundleItems())[0]);
        expect(await db().agentWork.findUniqueOrThrow({ where: { id: third.id } })).toMatchObject({
            source: `${sha256}#2`,
        });

        // An Agent that can no longer install bundles is refused the item once, and not again every ten minutes.
        await db().computeNode.update({ where: { id: server.id }, data: { capabilities: EVERYTHING } });
        await agentWorkService.pending(server.id);
        expect(await db().agentWork.findUniqueOrThrow({ where: { id: third.id } })).toMatchObject({
            state: "FAILED",
            refused: true,
            finishedAt: expect.any(Date),
        });
        await finishedAgo(third.id, 60);
        await agentWorkService.pending(server.id);
        const bundleRows = () => db().agentWork.count({ where: { serverId: server.id, kind: "bundle.apply" } });
        expect(await bundleRows()).toBe(3);
        // Once its Agent can, the bundle is sent again.
        await db().computeNode.update({ where: { id: server.id }, data: { capabilities: [...EVERYTHING, "bundle"] } });
        const fourth = required((await bundleItems())[0]);
        expect(await db().agentWork.findUniqueOrThrow({ where: { id: fourth.id } })).toMatchObject({
            source: `${sha256}#3`,
            state: "PENDING",
        });
    });

    it("fails what no Agent took before its deadline, on its source too", async () => {
        const server = await enrolledServer();
        const removal = await requestKeyRemoval(server.id);
        const [item] = (await agentWorkService.pending(server.id)).filter(({ kind }) => kind === "security.keyRemoval");
        // Two of the Agent's 5-minute pulls may pass after a deadline before it is given up on.
        await db().agentWork.update({ where: { id: item?.id }, data: { deadline: new Date(Date.now() - 5 * 60_000) } });
        await agentWorkService.reconcile();
        expect(await db().agentWork.findUniqueOrThrow({ where: { id: item?.id } })).toMatchObject({ state: "PENDING" });
        await agentWorkService.reconcile(new Date(Date.now() + 6 * 60_000));
        const reason = "The Server's Agent did not take this before its deadline.";
        expect(await db().agentWork.findUniqueOrThrow({ where: { id: item?.id } })).toMatchObject({
            state: "FAILED",
            error: reason,
            finishedAt: expect.any(Date),
        });
        expect(await db().sshKeyRemoval.findUniqueOrThrow({ where: { id: removal.id } })).toMatchObject({
            state: "FAILED",
            error: reason,
        });
    });

    it("runs a system update step's phase and moves the step on with its result", async () => {
        const server = await enrolledServer();
        const run = await db().systemUpdateRun.create({ data: { computeId: server.computeId, trigger: "MANUAL" } });
        const step = await db().systemUpdateStep.create({
            data: { runId: run.id, nodeId: server.id, position: 0, action: "UPDATE_ALL", state: "RUNNING" },
        });
        const [item] = (await agentWorkService.pending(server.id)).filter(({ kind }) => kind === "security.operation");
        expect(item?.payload).toEqual({ action: "UPDATE_ALL", kernel: null });
        await agentWorkService.record(server.id, { ...result(item?.id ?? "", "SUCCEEDED"), output: "upgraded" });
        expect(await db().systemUpdateStep.findUniqueOrThrow({ where: { id: step.id } })).toMatchObject({
            state: "DONE",
            output: "upgraded",
        });
    });

    it("records a restart report that races the first running reply", async () => {
        const server = await enrolledServer([...EVERYTHING, "reboot"]);
        const run = await db().systemUpdateRun.create({ data: { computeId: server.computeId, trigger: "MANUAL" } });
        const step = await db().systemUpdateStep.create({
            data: { runId: run.id, nodeId: server.id, position: 0, action: "RESTART", state: "RUNNING" },
        });
        const reboots = async () => (await agentWorkService.pending(server.id)).filter(({ kind }) => kind === "reboot");
        const [item] = await reboots();
        expect(item?.payload).toEqual({ kernel: null, fallbackKernel: null });
        const workId = required(item).id;

        const work = db().agentWork;
        const read = work.findFirst.bind(work);
        const reader: { findFirst: (...args: Parameters<typeof read>) => Promise<Awaited<ReturnType<typeof read>>> } =
            work;
        const spy = vi.spyOn(reader, "findFirst").mockImplementationOnce(async (args) => {
            const before = await read(args);
            await agentWorkService.record(server.id, result(workId, "RUNNING"));
            return before;
        });
        try {
            const answer = await agentWorkService.record(server.id, result(workId, "RESTARTING"));
            expect(answer).toBe("recorded");
            expect(await db().agentWork.findUniqueOrThrow({ where: { id: workId } })).toMatchObject({
                state: "RESTARTING",
            });
            expect(await db().systemUpdateStep.findUniqueOrThrow({ where: { id: step.id } })).toMatchObject({
                state: "RESTARTING",
            });
        } finally {
            spy.mockRestore();
        }
    });

    it("keeps a restart's item while the Server is away, and takes its end from the Agent that came back", async () => {
        const server = await enrolledServer([...EVERYTHING, "reboot"]);
        const run = await db().systemUpdateRun.create({ data: { computeId: server.computeId, trigger: "MANUAL" } });
        const step = await db().systemUpdateStep.create({
            data: { runId: run.id, nodeId: server.id, position: 0, action: "RESTART", state: "RUNNING" },
        });
        const reboots = async () => (await agentWorkService.pending(server.id)).filter(({ kind }) => kind === "reboot");
        const [item] = await reboots();
        expect(item?.payload).toEqual({ kernel: null, fallbackKernel: null });
        const workId = required(item).id;

        await agentWorkService.record(server.id, result(workId, "RESTARTING"));
        expect(await db().systemUpdateStep.findUniqueOrThrow({ where: { id: step.id } })).toMatchObject({
            state: "RESTARTING",
        });
        // The Server is away: its item is neither retired nor made again.
        expect((await reboots()).map(({ id }) => id)).toEqual([workId]);

        const back = "The Server restarted on kernel 7.0.0-45-generic.";
        await agentWorkService.record(server.id, { ...result(workId, "SUCCEEDED"), output: back });
        expect(await db().systemUpdateStep.findUniqueOrThrow({ where: { id: step.id } })).toMatchObject({
            state: "RESTARTING",
            output: back,
        });
        expect(await db().agentWork.findUniqueOrThrow({ where: { id: workId } })).toMatchObject({
            state: "SUCCEEDED",
            finishedAt: expect.any(Date),
        });
        expect(await reboots()).toEqual([]);
        expect(await db().agentWork.count({ where: { serverId: server.id, kind: "reboot" } })).toBe(1);
    });

    it("fails a restart the Agent that came back says went wrong", async () => {
        const server = await enrolledServer([...EVERYTHING, "reboot"]);
        const run = await db().systemUpdateRun.create({ data: { computeId: server.computeId, trigger: "MANUAL" } });
        const step = await db().systemUpdateStep.create({
            data: { runId: run.id, nodeId: server.id, position: 0, action: "RESTART", state: "RUNNING" },
        });
        const [item] = (await agentWorkService.pending(server.id)).filter(({ kind }) => kind === "reboot");
        const workId = required(item).id;
        await agentWorkService.record(server.id, result(workId, "RESTARTING"));
        await agentWorkService.pending(server.id);
        const error = "The Server did not restart: its Agent started again in the same boot.";
        await agentWorkService.record(server.id, { ...result(workId, "FAILED"), error });
        expect(await db().systemUpdateStep.findUniqueOrThrow({ where: { id: step.id } })).toMatchObject({
            state: "FAILED",
            error,
        });
        expect(await db().systemUpdateRun.findUniqueOrThrow({ where: { id: run.id } })).toMatchObject({
            state: "FAILED",
            lastError: `${server.name}: ${error}`,
        });
    });

    it("cleans a Server whose Agent can, one item per lease, and refuses one whose Agent cannot", async () => {
        const server = await enrolledServer();
        const task = await db().computeNodeCleanupTask.create({ data: { nodeId: server.id, eraseData: true } });
        const [uninstall] = (await agentWorkService.pending(server.id)).filter(({ kind }) => kind === "cleanup");
        expect(uninstall?.payload).toEqual({ mode: "UNINSTALL", eraseData: true });
        expect((await agentWorkService.pending(server.id)).filter(({ kind }) => kind === "cleanup")).toHaveLength(1);
        await agentWorkService.record(server.id, result(uninstall?.id ?? "", "SUCCEEDED"));
        const [finalize] = (await agentWorkService.pending(server.id)).filter(({ kind }) => kind === "cleanup");
        expect(finalize?.payload).toEqual({ mode: "FINALIZE", eraseData: true });
        await agentWorkService.record(server.id, result(finalize?.id ?? "", "SUCCEEDED"));
        expect(await db().computeNodeCleanupTask.findUniqueOrThrow({ where: { id: task.id } })).toMatchObject({
            status: "SUCCEEDED",
        });

        const unable = await enrolledServer(["security.report"]);
        const refused = await db().computeNodeCleanupTask.create({ data: { nodeId: unable.id } });
        expect((await agentWorkService.pending(unable.id)).filter(({ kind }) => kind === "cleanup")).toEqual([]);
        expect(await db().computeNodeCleanupTask.findUniqueOrThrow({ where: { id: refused.id } })).toMatchObject({
            status: "FAILED",
            attempts: 5,
            lastError: expect.stringContaining('lacks the "cleanup" capability'),
        });
        await agentWorkService.pending(unable.id);
        expect(await db().agentWork.count({ where: { serverId: unable.id, kind: "cleanup" } })).toBe(1);
    });

    it("makes nothing before a Server's first session, nor for a revoked one", async () => {
        const server = await enrolledServer();
        await requestKeyRemoval(server.id);
        const heard = await db().agentSession.findMany({ where: { serverId: server.id } });
        await db().agentSession.deleteMany({ where: { serverId: server.id } });
        expect(await agentWorkService.pending(server.id)).toEqual([]);
        expect(await db().agentWork.count({ where: { serverId: server.id } })).toBe(0);
        await db().agentSession.createMany({ data: heard });
        expect(kinds(await agentWorkService.pending(server.id))).toEqual(["security.desired", "security.keyRemoval"]);
        await serverEnrollmentService.revoke(server.id);
        await db().computeNode.update({ where: { id: server.id }, data: { securityCheckRequestedAt: new Date() } });
        await agentWorkService.pending(server.id);
        expect(await db().agentWork.count({ where: { serverId: server.id } })).toBe(2);
        expect(dataAccess.client).toBe(db());
    });

    describe("when something fails on the way", () => {
        const MINUTES = 60_000;
        const later = (minutes: number) => new Date(Date.now() + minutes * MINUTES);
        afterEach(() => vi.restoreAllMocks());

        /** A key removal item of a new Server, and the removal it comes from. */
        async function keyRemovalItem() {
            const server = await enrolledServer();
            const removal = await requestKeyRemoval(server.id);
            const [item] = (await agentWorkService.pending(server.id)).filter(
                ({ kind }) => kind === "security.keyRemoval",
            );
            return { server, removal, id: item?.id ?? "" };
        }

        const removedActivities = (nodeId: string) =>
            db().securityActivity.count({ where: { nodeId, action: "server.ssh_key.removed" } });

        function source(kind: string) {
            const found = sourceOf(kind);
            assert.isDefined(found);
            return found;
        }

        it("applies a result to its source once across instances, with a source that does not guard itself", async () => {
            const { server, id } = await keyRemovalItem();
            const applied = vi.spyOn(source("security.keyRemoval"), "record").mockResolvedValue(undefined);
            const succeeded = result(id, "SUCCEEDED", { removed: 1 });
            await Promise.all([1, 2, 3].map(() => agentWorkService.record(server.id, succeeded)));
            await agentWorkService.record(server.id, succeeded);
            expect(applied).toHaveBeenCalledOnce();
        });

        it("applies a result again when its source failed and the claim could not be given back", async () => {
            const { server, removal, id } = await keyRemovalItem();
            const applied = vi
                .spyOn(source("security.keyRemoval"), "record")
                .mockRejectedValueOnce(new Error("database restarting"));
            vi.spyOn(
                agentWorkService as unknown as { giveBack: () => Promise<void> },
                "giveBack",
            ).mockRejectedValueOnce(new Error("database restarting"));
            const succeeded = result(id, "SUCCEEDED", { removed: 1 });
            await expect(agentWorkService.record(server.id, succeeded)).rejects.toThrow("database restarting");
            // The Agent sends it again at once: the first try may still be applying it, so this one leaves it.
            expect(await agentWorkService.record(server.id, succeeded)).toBe("recorded");
            expect(applied).toHaveBeenCalledOnce();
            await agentWorkService.reconcile(later(12));
            expect(applied).toHaveBeenCalledTimes(2);
            expect(await db().sshKeyRemoval.findUniqueOrThrow({ where: { id: removal.id } })).toMatchObject({
                state: "SUCCEEDED",
            });
            expect(await db().agentWork.findUniqueOrThrow({ where: { id } })).toMatchObject({
                finishedAt: expect.any(Date),
            });
            await agentWorkService.reconcile(later(14));
            await agentWorkService.record(server.id, succeeded);
            expect(applied).toHaveBeenCalledTimes(2);
            expect(await removedActivities(server.id)).toBe(1);
        });

        it("applies a final state a stopped instance left unapplied when the Agent sends it again", async () => {
            const { server, removal, id } = await keyRemovalItem();
            // What an instance that stopped between taking the result and telling its source leaves.
            await db().agentWork.update({
                where: { id },
                data: { state: "SUCCEEDED", attempt: 1, data: { removed: 1 } },
            });
            expect(await agentWorkService.record(server.id, result(id, "SUCCEEDED", { removed: 1 }))).toBe("recorded");
            expect(await db().sshKeyRemoval.findUniqueOrThrow({ where: { id: removal.id } })).toMatchObject({
                state: "SUCCEEDED",
                removed: 1,
            });
            expect(await db().agentWork.findUniqueOrThrow({ where: { id } })).toMatchObject({
                finishedAt: expect.any(Date),
            });
            expect(await removedActivities(server.id)).toBe(1);
        });

        it("tells a source of a refusal it could not be told of at first", async () => {
            const server = await enrolledServer(["security.report"]);
            const removal = await requestKeyRemoval(server.id);
            vi.spyOn(source("security.keyRemoval"), "record").mockRejectedValueOnce(new Error("database restarting"));
            const log = vi.spyOn(console, "error").mockImplementation(() => undefined);
            await agentWorkService.pending(server.id);
            expect(log).toHaveBeenCalled();
            expect(await db().sshKeyRemoval.findUniqueOrThrow({ where: { id: removal.id } })).toMatchObject({
                state: "PENDING",
            });
            await agentWorkService.reconcile(later(12));
            expect(await db().sshKeyRemoval.findUniqueOrThrow({ where: { id: removal.id } })).toMatchObject({
                state: "FAILED",
                error: expect.stringContaining('lacks the "security.keyRemoval" capability'),
            });
        });

        it("finishes a cleanup item whose task has moved on, rather than failing its result for good", async () => {
            const server = await enrolledServer();
            const task = await db().computeNodeCleanupTask.create({ data: { nodeId: server.id } });
            const [item] = (await agentWorkService.pending(server.id)).filter(({ kind }) => kind === "cleanup");
            // Someone gave up on the cleanup meanwhile: the task left the lease the item ran under.
            await db().computeNodeCleanupTask.update({ where: { id: task.id }, data: { status: "FAILED" } });
            const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
            expect(await agentWorkService.record(server.id, result(item?.id ?? "", "SUCCEEDED"))).toBe("recorded");
            expect(warn).toHaveBeenCalled();
            expect(await db().agentWork.findUniqueOrThrow({ where: { id: item?.id } })).toMatchObject({
                state: "SUCCEEDED",
                finishedAt: expect.any(Date),
            });
        });

        it("goes on delivering the other items when one item's source fails", async () => {
            const server = await enrolledServer();
            await db().agentSession.create({
                data: {
                    id: crypto.randomUUID(),
                    serverId: server.id,
                    gatewayInstance: "11111111-1111-4111-8111-111111111111",
                    gatewayUrl: gateway.url,
                    protocol: 1,
                    capabilities: EVERYTHING,
                    agentVersion: "0.62.0",
                    connectedAt: new Date(),
                    renewedAt: new Date(),
                },
            });
            const removal = await requestKeyRemoval(server.id);
            const items = await agentWorkService.pending(server.id);
            for (const item of items) gateway.journal.set(item.id, { state: "SUCCEEDED", attempt: 1, data: null });
            const removalItem = items.find(({ kind }) => kind === "security.keyRemoval");
            gateway.journal.set(removalItem?.id ?? "", { state: "SUCCEEDED", attempt: 1, data: { removed: 1 } });
            vi.spyOn(source("security.desired"), "record").mockRejectedValue(new Error("database restarting"));
            const log = vi.spyOn(console, "error").mockImplementation(() => undefined);
            await agentWorkService.deliver(server.id);
            expect(log).toHaveBeenCalled();
            expect(await db().sshKeyRemoval.findUniqueOrThrow({ where: { id: removal.id } })).toMatchObject({
                state: "SUCCEEDED",
            });
        });

        it("refuses an item still waiting when the Server's next hello lacks what it needs", async () => {
            const server = await enrolledServer();
            const removal = await requestKeyRemoval(server.id);
            expect(kinds(await agentWorkService.pending(server.id))).toContain("security.keyRemoval");
            await db().computeNode.update({ where: { id: server.id }, data: { capabilities: ["security.report"] } });
            expect(kinds(await agentWorkService.pending(server.id))).not.toContain("security.keyRemoval");
            expect(await db().sshKeyRemoval.findUniqueOrThrow({ where: { id: removal.id } })).toMatchObject({
                state: "FAILED",
                error: expect.stringContaining('lacks the "security.keyRemoval" capability'),
            });
        });

        it("leaves an item another instance finished alone when its own slow tell fails late", async () => {
            const { server, removal, id } = await keyRemovalItem();
            let failFirst: (error: Error) => void = () => undefined;
            const record = source("security.keyRemoval").record.bind(source("security.keyRemoval"));
            const applied = vi
                .spyOn(source("security.keyRemoval"), "record")
                .mockImplementationOnce(
                    () =>
                        new Promise((_resolve, reject) => {
                            failFirst = reject;
                        }),
                )
                .mockImplementation(record);
            const succeeded = result(id, "SUCCEEDED", { removed: 1 });
            const first = agentWorkService.record(server.id, succeeded);
            await vi.waitFor(() => expect(applied).toHaveBeenCalledOnce());
            // The first tell takes so long that the worker takes it as lost, tells the source again and finishes.
            await agentWorkService.reconcile(later(15));
            expect(applied).toHaveBeenCalledTimes(2);
            failFirst(new Error("the first tell timed out"));
            await expect(first).rejects.toThrow("the first tell timed out");
            expect(await db().agentWork.findUniqueOrThrow({ where: { id } })).toMatchObject({
                state: "SUCCEEDED",
                finishedAt: expect.any(Date),
            });
            // The Agent sends it again: nothing is left to apply.
            expect(await agentWorkService.record(server.id, succeeded)).toBe("recorded");
            expect(applied).toHaveBeenCalledTimes(2);
            expect(await db().sshKeyRemoval.findUniqueOrThrow({ where: { id: removal.id } })).toMatchObject({
                state: "SUCCEEDED",
            });
        });

        it("gives a failed claim back whole, its result's text included", async () => {
            const { server, id } = await keyRemovalItem();
            vi.spyOn(source("security.keyRemoval"), "record").mockRejectedValueOnce(new Error("database restarting"));
            const failed = { ...result(id, "FAILED", { removed: 0 }), output: "out", error: "no such key" };
            await expect(agentWorkService.record(server.id, failed)).rejects.toThrow("database restarting");
            expect(await db().agentWork.findUniqueOrThrow({ where: { id } })).toMatchObject({
                state: "PENDING",
                attempt: 0,
                output: null,
                error: null,
                data: null,
                applyingSince: null,
            });
        });

        it("gives up on a source that keeps failing, and raises an Alert for the Server", async () => {
            const { server, removal, id } = await keyRemovalItem();
            const applied = vi
                .spyOn(source("security.keyRemoval"), "record")
                .mockRejectedValue(new Error("the removal's row is locked"));
            const succeeded = result(id, "SUCCEEDED", { removed: 1 });
            for (let attempt = 0; attempt < 12; attempt++) {
                await agentWorkService.record(server.id, succeeded).catch(() => undefined);
            }
            expect(applied).toHaveBeenCalledTimes(10);
            expect(await db().agentWork.findUniqueOrThrow({ where: { id } })).toMatchObject({
                state: "FAILED",
                finishedAt: expect.any(Date),
                error: expect.stringContaining("the removal's row is locked"),
            });
            await agentWorkService.reconcile();
            expect(applied).toHaveBeenCalledTimes(10);
            const alert = await db().alert.findFirstOrThrow({
                where: { kind: "SERVER_WORK_FAILED", resolvedAt: null },
            });
            expect(alert).toMatchObject({ subjectId: server.id, computeId: server.computeId });
            expect(alert.detail).toContain("the removal's row is locked");
            expect(await db().sshKeyRemoval.findUniqueOrThrow({ where: { id: removal.id } })).toMatchObject({
                state: "PENDING",
            });
        });

        it("gives up on a cleanup item the Agent never finished, so a later cleanup can run", async () => {
            const server = await enrolledServer();
            const task = await db().computeNodeCleanupTask.create({ data: { nodeId: server.id } });
            const [item] = (await agentWorkService.pending(server.id)).filter(({ kind }) => kind === "cleanup");
            await agentWorkService.record(server.id, result(item?.id ?? "", "RUNNING"));
            // The Agent started it and was never heard of again.
            await db().agentWork.update({
                where: { id: item?.id },
                data: { deadline: new Date(Date.now() - 25 * 3_600_000) },
            });
            await agentWorkService.reconcile();
            expect(await db().agentWork.findUniqueOrThrow({ where: { id: item?.id } })).toMatchObject({
                state: "FAILED",
                finishedAt: expect.any(Date),
                error: "The Server's Agent did not finish this within a day of its deadline.",
            });
            expect(await db().computeNodeCleanupTask.findUniqueOrThrow({ where: { id: task.id } })).toMatchObject({
                status: "FAILED",
            });
            const [next] = (await agentWorkService.pending(server.id)).filter(({ kind }) => kind === "cleanup");
            expect(next?.id).toBeDefined();
            expect(next?.id).not.toBe(item?.id);
        });

        it("fails an item whose final result it cannot read, on its source too", async () => {
            const { server, removal, id } = await keyRemovalItem();
            const unreadable = result(id, "SUCCEEDED", { sshPasswordKept: true });
            expect(await agentWorkService.record(server.id, unreadable)).toBe("invalid");
            const reason = "Fastploy could not read the Agent's result.";
            expect(await db().agentWork.findUniqueOrThrow({ where: { id } })).toMatchObject({
                state: "FAILED",
                error: reason,
                finishedAt: expect.any(Date),
            });
            expect(await db().sshKeyRemoval.findUniqueOrThrow({ where: { id: removal.id } })).toMatchObject({
                state: "FAILED",
                error: reason,
            });
            // An unreadable RUNNING changes nothing: the final result may still come.
            const other = await keyRemovalItem();
            await agentWorkService.recordUnreadable(other.server.id, other.id, "RUNNING");
            await agentWorkService.recordUnreadable(other.server.id, "0a1b2c3d-0099-4000-8000-000000000099", "FAILED");
            expect(await db().agentWork.findUniqueOrThrow({ where: { id: other.id } })).toMatchObject({
                state: "PENDING",
            });
            await agentWorkService.recordUnreadable(other.server.id, other.id, undefined);
            expect(await db().agentWork.findUniqueOrThrow({ where: { id: other.id } })).toMatchObject({
                state: "FAILED",
            });
        });

        it("goes on delivering past an item the Agent refuses, and stops when it cannot be reached", async () => {
            const server = await enrolledServer();
            await db().agentSession.create({
                data: {
                    id: crypto.randomUUID(),
                    serverId: server.id,
                    gatewayInstance: "11111111-1111-4111-8111-111111111111",
                    gatewayUrl: gateway.url,
                    protocol: 1,
                    capabilities: EVERYTHING,
                    agentVersion: "0.62.0",
                    connectedAt: new Date(),
                    renewedAt: new Date(),
                },
            });
            await requestKeyRemoval(server.id);
            const items = await agentWorkService.pending(server.id);
            const [refused, next] = items;
            assert.isDefined(refused);
            assert.isDefined(next);
            gateway.answers.set(refused.id, 400);
            const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
            await agentWorkService.deliver(server.id);
            expect(warn).toHaveBeenCalled();
            expect(gateway.sent.map(({ item }) => item.id)).toEqual([refused.id, next.id]);
            expect(await db().agentWork.findUniqueOrThrow({ where: { id: next.id } })).toMatchObject({
                state: "RUNNING",
            });
            gateway.sent.length = 0;
            gateway.answers.set(refused.id, 503);
            await agentWorkService.deliver(server.id);
            expect(gateway.sent.map(({ item }) => item.id)).toEqual([refused.id]);
        });

        it("delivers again shortly after its open session could not be reached", async () => {
            const server = await enrolledServer();
            await db().agentSession.create({
                data: {
                    id: crypto.randomUUID(),
                    serverId: server.id,
                    gatewayInstance: "11111111-1111-4111-8111-111111111111",
                    gatewayUrl: gateway.url,
                    protocol: 1,
                    capabilities: EVERYTHING,
                    agentVersion: "0.62.0",
                    connectedAt: new Date(),
                    renewedAt: new Date(),
                },
            });
            await requestKeyRemoval(server.id);
            const [busy, next] = await agentWorkService.pending(server.id);
            assert.isDefined(busy);
            assert.isDefined(next);
            gateway.answers.set(busy.id, 504);
            agentWorkService.redeliverAfterMs = [50];
            try {
                await agentWorkService.deliver(server.id);
                expect(gateway.sent.map(({ item }) => item.id)).toEqual([busy.id]);
                gateway.answers.delete(busy.id);
                await vi.waitFor(() => expect(gateway.sent.map(({ item }) => item.id)).toContain(next.id));
                // The gateway takes the item before the redelivery records it as running.
                await vi.waitFor(async () =>
                    expect(await db().agentWork.findUniqueOrThrow({ where: { id: next.id } })).toMatchObject({
                        state: "RUNNING",
                    }),
                );
            } finally {
                agentWorkService.redeliverAfterMs = [];
            }
        });

        it("records a key removal and its activity once when its result is told twice at once", async () => {
            const server = await enrolledServer();
            const removal = await requestKeyRemoval(server.id);
            const { default: serverAccessService } = await import("@/server/compute/server-access.service");
            const outcome = { id: removal.id, state: "SUCCEEDED" as const, removed: 1 };
            const told = await Promise.all([
                serverAccessService.recordRemovalFor(server, outcome),
                serverAccessService.recordRemovalFor(server, outcome),
            ]);
            expect(told.sort()).toEqual([false, true]);
            expect(await removedActivities(server.id)).toBe(1);
        });

        it("makes the next occurrence after the oldest ones were deleted", async () => {
            const server = await enrolledServer();
            const [first] = await agentWorkService.pending(server.id);
            assert.isDefined(first);
            // A month on, the first occurrence was deleted and only the second, finished, remains.
            await db().agentWork.update({
                where: { id: first.id },
                data: { source: `${first.revision}#1`, finishedAt: new Date() },
            });
            const [next] = (await agentWorkService.pending(server.id)).filter(
                ({ kind }) => kind === "security.desired",
            );
            expect(next?.revision).toBe(first.revision);
            expect(await db().agentWork.findUniqueOrThrow({ where: { id: next?.id } })).toMatchObject({
                source: `${first.revision}#2`,
            });
        });
    });
});

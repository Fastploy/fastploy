import { openTestSession } from "@/__tests__/agent-identity-test.utils";
import { protocolV1Fixture } from "@/__tests__/agent-protocol.utils";
import { type FakeServer, startFakeAgent } from "@/__tests__/fake-agent.utils";
import { migrationStatements } from "@/__tests__/migration-test.utils";
import { createPrismaTestContext } from "@/__tests__/prisma-test.utils";
import alertDetectionService from "@/server/alerts/alert-detection.service";
import runtimeAlertsService from "@/server/alerts/runtime-alerts.service";
import agentWorkService from "@/server/compute/agent-work.service";
import { ComputeRegistrationTokenUtils } from "@/server/compute/compute-registration-token.utils";
import computeServerService from "@/server/compute/compute-server.service";
import securityPolicyService from "@/server/compute/security-policy.service";
import serverInstallProgressService from "@/server/compute/server-install-progress.service";
import serverSecurityService from "@/server/compute/server-security.service";
import { AGENT_CAPABILITIES } from "@/shared/agent-protocol/v1/capabilities";
import type { AgentWorkItem, AgentWorkKind } from "@/shared/agent-protocol/v1/index";

const MINUTE_MS = 60_000;
const NO_NFT = "fork/exec /usr/sbin/nft: no such file or directory";

type Report = { collectedAt: string; firewall: { nftablesTables: string[]; ufwActive: boolean; filtering: boolean } };

/** The Server's `kind` documents fail while `broken`; it applies everything else. */
function failing(server: FakeServer, kind: AgentWorkKind) {
    const apply = server.answer;
    const state = { broken: true };
    server.answer = (item: AgentWorkItem) =>
        state.broken && item.kind === kind ? { state: "FAILED", error: NO_NFT } : apply(item);
    return state;
}

/**
 * A Server's firewall from the control plane's side: a document that failed goes out again until it is applied, a
 * Server takes Apps only once its firewall is confirmed, and one whose firewall does not work says so.
 */
describe("A Server's firewall", () => {
    const ctx = createPrismaTestContext("firewall");
    const db = () => ctx.getDataAccess().client;
    let fake: Awaited<ReturnType<typeof startFakeAgent>>;
    let server: FakeServer;

    beforeEach(async () => {
        vi.stubEnv("BETTER_AUTH_SECRET", "firewall-integration-secret");
        vi.stubEnv("FP_PLATFORM_DOMAIN", "fastploy.test");
        vi.stubEnv("FP_AGENT_GATEWAY_KEY", "firewall-integration-gateway-key-000001");
        fake = await startFakeAgent();
        server = fake.servers[0] as FakeServer;
    });
    afterEach(async () => {
        await fake.close();
        vi.unstubAllEnvs();
    });

    const node = () => db().computeNode.findUniqueOrThrow({ where: { id: server.id }, include: { compute: true } });
    const sent = (kind: AgentWorkKind) => server.documents(kind).length;
    const deliver = () => agentWorkService.deliver(server.id);
    const reconnect = () => openTestSession(server.id, server.identity, fake.gatewayUrl, AGENT_CAPABILITIES);

    /** As if everything so far, the session's start too, happened this much earlier. */
    async function pass(minutes: number) {
        const earlier = (at: Date) => new Date(at.getTime() - minutes * MINUTE_MS);
        for (const { id, finishedAt } of await db().agentWork.findMany({ where: { finishedAt: { not: null } } }))
            await db().agentWork.update({ where: { id }, data: { finishedAt: finishedAt && earlier(finishedAt) } });
        for (const { id, connectedAt } of await db().agentSession.findMany())
            await db().agentSession.update({ where: { id }, data: { connectedAt: earlier(connectedAt) } });
    }

    const sample = {
        ...protocolV1Fixture<Report>("report.security.json"),
        accounts: {
            extraRootAccounts: [],
            emptyPasswordAccounts: [],
            passwordAccounts: [],
            keyAccounts: [],
            administrators: [],
        },
    };
    const report = (firewall: Partial<Report["firewall"]>, collectedAt = new Date()) =>
        server.securityReport({
            ...sample,
            collectedAt: collectedAt.toISOString(),
            firewall: { ...sample.firewall, ...firewall },
        });
    const noFirewall = { nftablesTables: [], filtering: false };

    const firewallFindings = async () => {
        const { servers } = await serverSecurityService.getComputeSecurity(fake.computeId);
        return servers.flatMap(({ findings }) =>
            findings.filter(({ id }) => id === "firewall-not-loaded" || id === "lockdown-failed"),
        );
    };
    const openAlerts = async () => {
        await alertDetectionService.checkServerSecurity();
        return db().alert.findMany({ where: { kind: "SERVER_SECURITY_RISK", resolvedAt: null } });
    };

    describe("a document that failed", () => {
        it.each([
            ["security.desired", "securityAppliedRevision"],
            ["workloads.desired", "workloadsAppliedRevision"],
            ["net.config", "netAppliedRevision"],
        ] as const)(
            "is not recorded as applied, and goes out again after a growing wait until it is: %s",
            async (kind, applied) => {
                // A Server that applied earlier workloads and network documents gets the next ones, even empty.
                await db().computeNode.update({
                    where: { id: server.id },
                    data: { workloadsAppliedRevision: "earlier", netAppliedRevision: "earlier" },
                });
                const before = (await node())[applied];
                const agent = failing(server, kind);

                await deliver();
                await deliver();
                expect((await node())[applied]).toBe(before);
                expect(sent(kind)).toBe(1);
                // One minute, then two.
                await pass(1);
                await deliver();
                expect(sent(kind)).toBe(2);
                await pass(1);
                await deliver();
                expect(sent(kind)).toBe(2);
                await pass(1);
                agent.broken = false;
                await deliver();
                expect(sent(kind)).toBe(3);
                expect((await node())[applied]).toBe(server.latest(kind)?.revision);
                await pass(120);
                await deliver();
                expect(sent(kind)).toBe(3);
            },
        );

        it("waits no longer than an hour, however often it failed", async () => {
            failing(server, "security.desired");
            for (let attempt = 1; attempt <= 9; attempt++) {
                await deliver();
                expect(sent("security.desired")).toBe(attempt);
                await pass(60);
            }
        });

        it("goes out at once when the Agent reconnects with the same capabilities", async () => {
            const agent = failing(server, "security.desired");
            await deliver();
            agent.broken = false;
            await reconnect();
            await server.pull();
            expect(sent("security.desired")).toBe(2);
            expect(await node()).toMatchObject({
                securityAppliedRevision: server.latest("security.desired")?.revision,
                securityApplyError: null,
            });
        });
    });

    it("repairs a Server whose failed revision was recorded as applied, with nobody choosing Re-apply", async () => {
        const desired = await securityPolicyService.desiredStateFor(server.id);
        const revision = desired?.revision ?? "";
        const kinds = ["security.desired", "workloads.desired", "net.config"] as const;
        const base = { serverId: server.id, payload: {}, deadline: new Date(), finishedAt: new Date() };
        await db().agentWork.createMany({
            data: [
                { ...base, kind: "net.config", source: "accepted", revision: "accepted", state: "SUCCEEDED" },
                ...kinds.map((kind) => ({ ...base, kind, source: revision, revision, state: "FAILED" })),
            ],
        });
        await db().computeNode.update({
            where: { id: server.id },
            data: {
                securityAppliedRevision: revision,
                securityAppliedAt: new Date(),
                securityApplyError: NO_NFT,
                workloadsAppliedRevision: revision,
                netAppliedRevision: revision,
            },
        });
        for (const statement of await migrationStatements("20270107090000_failed_revision_not_applied"))
            if (statement.startsWith("UPDATE")) await db().$executeRawUnsafe(statement);

        expect(await node()).toMatchObject({
            securityAppliedRevision: null,
            securityAppliedAt: null,
            securityFailedRevision: revision,
            workloadsAppliedRevision: null,
            netAppliedRevision: "accepted",
        });
        await reconnect();
        await server.pull();
        expect(await node()).toMatchObject({ securityAppliedRevision: revision, securityApplyError: null });
    });

    it("is sent again when the Server reports that the firewall it applied is gone", async () => {
        await deliver();
        expect(sent("security.desired")).toBe(1);
        // The Agent puts its rules back by itself first.
        expect((await report(noFirewall)).status).toBe(200);
        await deliver();
        expect(sent("security.desired")).toBe(1);

        await db().computeNode.update({
            where: { id: server.id },
            data: { securityAppliedAt: new Date(Date.now() - 10 * MINUTE_MS) },
        });
        await report(noFirewall);
        await deliver();
        expect(sent("security.desired")).toBe(2);
    });

    it("gets each document its Server lost again at once, even an empty one, and no other", async () => {
        // A Server that applied workloads, network and storage documents earlier; what it should have now is empty.
        await db().computeNode.update({
            where: { id: server.id },
            data: {
                workloadsAppliedRevision: "earlier",
                netAppliedRevision: "earlier",
                storageAppliedRevision: "earlier",
            },
        });
        const kinds = [
            "security.desired",
            "mesh.config",
            "workloads.desired",
            "net.config",
            "proxy.config",
            "storage.credentials",
        ] as const;
        const counts = () => kinds.map(sent);
        await deliver();
        expect(counts()).toEqual([1, 1, 1, 1, 1, 1]);
        await reconnect();
        await server.pull();
        expect(counts()).toEqual([1, 1, 1, 1, 1, 1]);

        for (const [index, kind] of kinds.entries()) {
            const before = counts();
            await openTestSession(server.id, server.identity, fake.gatewayUrl, AGENT_CAPABILITIES, {
                lostDocuments: [kind],
            });
            await server.pull();
            expect(counts()).toEqual(before.map((count, other) => (other === index ? count + 1 : count)));
        }
        await reconnect();
        await server.pull();
        expect(counts()).toEqual([2, 2, 2, 2, 2, 2]);
        expect(await node()).toMatchObject({
            securityAppliedRevision: server.latest("security.desired")?.revision,
            workloadsAppliedRevision: server.latest("workloads.desired")?.revision,
        });
    });

    it("asks for another report while the last one was collected before the firewall was applied", async () => {
        const before = new Date(Date.now() - 1000);
        await deliver();
        await report(noFirewall, before);
        await deliver();
        expect(server.operations("security.report")).toHaveLength(1);
        // What that report says of the firewall is older than the rules.
        expect(await firewallFindings()).toEqual([]);
    });

    describe("and its installation", () => {
        const setupCode = ComputeRegistrationTokenUtils.generate();

        beforeEach(async () => {
            const { enrollmentTokenId } = await db().computeNode.update({
                where: { id: server.id },
                data: { status: "ENROLLING" },
            });
            await db().compute.update({ where: { id: fake.computeId }, data: { status: "CONNECTING" } });
            await db().computeRegistrationToken.update({
                where: { id: enrollmentTokenId ?? "" },
                data: { tokenHash: ComputeRegistrationTokenUtils.hash(setupCode) },
            });
        });

        const statuses = async () => {
            const { status, compute } = await node();
            return [status, compute.status];
        };
        const installed = () => server.progress({ step: "installed", state: "SUCCEEDED", detail: null });
        const lastStep = async () =>
            (await serverInstallProgressService.installOf(fake.computeId, setupCode)).steps.at(-1);

        it("takes no Apps after its installation until its firewall is applied", async () => {
            const agent = failing(server, "security.desired");
            await deliver();
            await installed();
            expect(await statuses()).toEqual(["ENROLLING", "CONNECTING"]);
            expect(await lastStep()).toEqual({
                step: "installed",
                state: "RUNNING",
                detail: `The Server takes Apps once its firewall is on. ${NO_NFT}`,
            });

            agent.broken = false;
            await reconnect();
            await server.pull();
            expect(await statuses()).toEqual(["ACTIVE", "READY"]);
            expect(await lastStep()).toEqual({ step: "installed", state: "SUCCEEDED", detail: null });
        });

        it("takes Apps once a report shows the firewall, when another part of the lockdown failed", async () => {
            failing(server, "security.desired");
            await deliver();
            await installed();
            await report(noFirewall);
            expect(await statuses()).toEqual(["ENROLLING", "CONNECTING"]);
            await report({});
            expect(await statuses()).toEqual(["ACTIVE", "READY"]);
        });

        it("takes Apps at once when its firewall was applied before the installation ended", async () => {
            await deliver();
            expect(await statuses()).toEqual(["ENROLLING", "CONNECTING"]);
            await installed();
            expect(await statuses()).toEqual(["ACTIVE", "READY"]);
        });

        it("stays active once it is, even when its firewall fails", async () => {
            await db().computeNode.update({ where: { id: server.id }, data: { status: "ACTIVE" } });
            failing(server, "security.desired");
            await deliver();
            await report(noFirewall);
            await installed();
            expect((await statuses())[0]).toBe("ACTIVE");
        });
    });

    it("is shown on the Security tab, on the Server and in an Alert while it does not work", async () => {
        const agent = failing(server, "security.desired");
        await deliver();
        // Before any report, the failure is all there is to go by.
        expect(await openAlerts()).toHaveLength(1);
        await report(noFirewall);

        expect((await securityPolicyService.getView(fake.computeId)).servers).toMatchObject([
            { status: "FAILED", error: NO_NFT },
        ]);
        expect(await firewallFindings()).toEqual([
            {
                id: "firewall-not-loaded",
                severity: "critical",
                title: "The firewall isn't protecting this Server",
                detail: expect.stringContaining(NO_NFT),
                remedy: expect.stringContaining("fastploy-agent repair"),
            },
        ]);
        expect(await computeServerService.getServerInfo(fake.computeId)).toMatchObject([{ firewallOk: false }]);
        expect(await openAlerts()).toMatchObject([
            { subjectId: server.id, detail: expect.stringContaining("The firewall isn't protecting this Server") },
        ]);

        agent.broken = false;
        await reconnect();
        await server.pull();
        expect((await securityPolicyService.getView(fake.computeId)).servers).toMatchObject([
            { status: "APPLIED", error: null },
        ]);
        expect(await firewallFindings()).toEqual([]);
        expect(await computeServerService.getServerInfo(fake.computeId)).toMatchObject([{ firewallOk: true }]);
        expect(await openAlerts()).toEqual([]);
    });

    it("is named as why a Server's Apps are down after a boot that could not load it", async () => {
        vi.spyOn(process, "uptime").mockReturnValue(3600);
        const unhealthy = async () => {
            await runtimeAlertsService.checkServers();
            return db().alert.findMany({ where: { kind: "SERVER_UNHEALTHY", resolvedAt: null } });
        };
        const boot = async (healthy: boolean, firewall: Partial<Report["firewall"]>) => {
            server.journal.healthy = healthy;
            expect((await server.report(server.journal.heartbeat())).status).toBe(200);
            await report(firewall);
        };
        await deliver();
        expect((await server.report(server.journal.snapshot())).status).toBe(200);

        await boot(false, noFirewall);
        expect(await computeServerService.getServerInfo(fake.computeId)).toMatchObject([
            { firewallOk: false, runtimeHealthy: false },
        ]);
        // A Server still being installed runs no Apps yet, which is no problem to alert about.
        expect(await unhealthy()).toEqual([]);
        await db().computeNode.update({
            where: { id: server.id },
            data: { createdAt: new Date(Date.now() - 60 * 60_000) },
        });
        expect(await unhealthy()).toMatchObject([
            {
                subjectId: server.id,
                detail: expect.stringContaining("Apps are down because its firewall isn't working"),
            },
        ]);

        // The rules are back before the Apps are, and then nothing blames the firewall.
        await boot(false, {});
        expect(await unhealthy()).toMatchObject([{ detail: expect.stringContaining("stopped responding") }]);
        await boot(true, {});
        expect(await unhealthy()).toEqual([]);
    });

    it("shows a lockdown that failed elsewhere as that, while the firewall itself is loaded", async () => {
        failing(server, "security.desired");
        await deliver();
        await report({});
        expect(await firewallFindings()).toMatchObject([{ id: "lockdown-failed", severity: "high", detail: NO_NFT }]);
        expect(await computeServerService.getServerInfo(fake.computeId)).toMatchObject([{ firewallOk: true }]);
        expect(await openAlerts()).toEqual([]);
    });
});

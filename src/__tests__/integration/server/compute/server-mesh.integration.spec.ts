import { issueTestSetupCode, testServerIdentity, testWireGuardKey } from "@/__tests__/agent-identity-test.utils";
import { createPrismaTestContext, createTestOrganizationAndCompute } from "@/__tests__/prisma-test.utils";
import agentWorkService from "@/server/compute/agent-work.service";
import serverEnrollmentService from "@/server/compute/server-enrollment.service";
import serverMeshService from "@/server/compute/server-mesh.service";
import serverReachabilityService from "@/server/compute/server-reachability.service";
import { nodeWorkSignal } from "@/server/signals/node-work.signal";
import { databaseNow } from "@/server/utils/database-now.utils";
import { meshConfigZodModel } from "@/shared/agent-protocol/v1/work";

const CAPABILITIES = ["mesh", "mesh.hub", "mesh.probe", "security.report"];

/**
 * The mesh's control-plane side against PostgreSQL: a Server joins with the key its facts name, its document is sent as
 * mesh.config work until it applied it, the outside probe answers only at the Server's own Cloudflare-seen addresses,
 * and a revoked Server leaves every document.
 */
/** A Server as the reachability sweep reads it, its Agent naming mesh.probe. */
const probed = { observedPublicIpv4: "127.0.0.1", capabilities: CAPABILITIES, reachabilityCheckedAt: null };

describe("the mesh of a Compute", () => {
    const ctx = createPrismaTestContext("server-mesh");
    const db = () => ctx.getDataAccess().client;

    beforeEach(() => {
        process.env.BETTER_AUTH_SECRET = "server-mesh-integration-secret";
        process.env.FP_PLATFORM_DOMAIN = "fastploy.test";
        process.env.FP_REACHABILITY_ALLOW = "127.0.0.0/8";
    });
    afterEach(() => {
        delete process.env.FP_REACHABILITY_ALLOW;
    });

    /** A Server enrolled, with a session whose hello named the mesh capabilities, and its facts recorded. */
    async function meshServer(computeId: string, name: string, lan: string[] = [], observedAddress = "127.0.0.1") {
        const identity = testServerIdentity();
        const setupCode = await issueTestSetupCode(computeId);
        const request = identity.enrollRequest(setupCode);
        const answer = await serverEnrollmentService.enroll(
            { ...request, facts: { ...request.facts, hostname: name } },
            { observedAddress },
        );
        await db().computeNode.update({ where: { id: answer.serverId }, data: { capabilities: CAPABILITIES } });
        await db().agentSession.create({
            data: {
                id: crypto.randomUUID(),
                serverId: answer.serverId,
                gatewayInstance: crypto.randomUUID(),
                gatewayUrl: "http://127.0.0.1:1",
                protocol: 1,
                capabilities: CAPABILITIES,
                agentVersion: "0.8.0",
                connectedAt: new Date(),
                renewedAt: new Date(),
            },
        });
        const key = testWireGuardKey(answer.serverId);
        await serverMeshService.recordFacts(answer.serverId, {
            mesh: { publicKey: key, listenPort: 51820, appliedRevision: null },
            addresses: { lan, publicIpv4: "203.0.113.99" },
        });
        return { id: answer.serverId, name, key, meshAddress: answer.meshAddress };
    }

    it("keeps a Server's key and LAN addresses, and never moves a key another Server holds", async () => {
        const { compute } = await createTestOrganizationAndCompute("mesh-facts");
        const first = await meshServer(compute.id, "first", ["192.168.1.10/24"]);
        const second = await meshServer(compute.id, "second");
        const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
        onTestFinished(() => warn.mockRestore());

        await serverMeshService.recordFacts(second.id, {
            mesh: { publicKey: first.key, listenPort: 51820, appliedRevision: null },
            addresses: { lan: ["192.168.1.11/24"], publicIpv4: null },
        });

        const rows = await db().computeNode.findMany({
            where: { computeId: compute.id },
            select: { id: true, wgPublicKey: true, endpoints: true },
            orderBy: { name: "asc" },
        });
        expect(rows).toEqual([
            { id: first.id, wgPublicKey: first.key, endpoints: { public: null, lan: ["192.168.1.10/24"] } },
            { id: second.id, wgPublicKey: second.key, endpoints: { public: null, lan: ["192.168.1.11/24"] } },
        ]);
        expect(warn).toHaveBeenCalledOnce();
    });

    it("wakes a Server whose facts brought its first key, so its first document goes out at once", async () => {
        // Install step 7 waits two minutes for it; the worker's own pass comes every five.
        const publish = vi.spyOn(nodeWorkSignal, "publish");
        onTestFinished(() => publish.mockRestore());
        const { compute } = await createTestOrganizationAndCompute("mesh-first");

        const alone = await meshServer(compute.id, "alone");

        expect(publish).toHaveBeenCalledWith({ nodeId: alone.id });
        publish.mockClear();
        await serverMeshService.recordFacts(alone.id, {
            mesh: { publicKey: alone.key, listenPort: 51820, appliedRevision: null },
            addresses: { lan: [], publicIpv4: "203.0.113.99" },
        });
        expect(publish).not.toHaveBeenCalled();
    });

    it("sends each Server its document as mesh.config until it applied that revision", async () => {
        const { compute } = await createTestOrganizationAndCompute("mesh-work");
        const first = await meshServer(compute.id, "first");
        const second = await meshServer(compute.id, "second");

        const [item, ...rest] = (await agentWorkService.pending(first.id)).filter(({ kind }) => kind === "mesh.config");
        expect(rest).toEqual([]);
        const payload = meshConfigZodModel.parse(item?.payload);
        expect(payload.self.address).toBe(first.meshAddress);
        // Its containers' subnet, given at enrollment.
        expect(payload.self.containerSubnet).toBe("10.42.0.0/23");
        // Two NAT Servers without a hub: RELAY until the relay lands, so neither is a WireGuard peer yet.
        expect(payload.peers).toEqual([
            expect.objectContaining({ server: "second", publicKey: second.key, path: "RELAY" }),
        ]);
        const desired = await serverMeshService.desiredFor(first.id);
        expect(item?.revision).toBe(desired?.revision);

        const recorded = await agentWorkService.record(first.id, {
            workId: item?.id ?? "",
            attempt: 1,
            state: "SUCCEEDED",
            output: null,
            error: null,
            data: { reverted: [] },
        });
        expect(recorded).toBe("recorded");
        const stored = await db().computeNode.findUniqueOrThrow({ where: { id: first.id } });
        expect(stored.meshAppliedRevision).toBe(desired?.revision);
        expect((await agentWorkService.pending(first.id)).filter(({ kind }) => kind === "mesh.config")).toEqual([]);
    });

    /** The Agent takes each round's nonces at once, as its mesh.probe executor does. */
    function agentTakesProbes() {
        const deliver = agentWorkService.deliver.bind(agentWorkService);
        const spy = vi.spyOn(agentWorkService, "deliver").mockImplementation(async (serverId) => {
            await deliver(serverId);
            const items = await db().agentWork.findMany({ where: { serverId, kind: "mesh.probe", state: "PENDING" } });
            for (const item of items) {
                await agentWorkService.record(serverId, {
                    workId: item.id,
                    attempt: 1,
                    state: "SUCCEEDED",
                    output: null,
                    error: null,
                    data: null,
                });
            }
        });
        serverReachabilityService.announceWaitMs = 2000;
        onTestFinished(() => spy.mockRestore());
    }

    it("probes only the Server's Cloudflare-seen address, once a minute, and takes only its own nonce back", async () => {
        agentTakesProbes();
        const { compute } = await createTestOrganizationAndCompute("mesh-probe");
        const hub = await meshServer(compute.id, "hub");
        const other = await meshServer(compute.id, "other", [], "127.0.0.2");
        const now = new Date();

        await serverReachabilityService.probe({ ...probed, id: hub.id, computeId: compute.id }, now);
        // The same address for another Server within the minute is not probed again.
        await serverReachabilityService.probe(
            { ...probed, id: other.id, computeId: compute.id },
            new Date(now.getTime() + 30_000),
        );
        const probes = await db().serverReachabilityProbe.findMany();
        expect(probes).toEqual([expect.objectContaining({ address: "127.0.0.1", serverId: hub.id, answeredAt: null })]);
        const nonce = probes[0]?.nonce ?? "";
        // The Agent was told the nonce before it was sent.
        const announced = await db().agentWork.findFirstOrThrow({ where: { serverId: hub.id, kind: "mesh.probe" } });
        expect(announced).toMatchObject({ state: "SUCCEEDED", payload: { nonces: [nonce] } });

        // Another Server returning the hub's nonce proves nothing about itself.
        await serverReachabilityService.recordAnswers(other.id, [nonce], now);
        expect((await db().computeNode.findUniqueOrThrow({ where: { id: other.id } })).reachability).toBeNull();

        await serverReachabilityService.recordAnswers(hub.id, [nonce], now);
        expect(await db().computeNode.findUniqueOrThrow({ where: { id: hub.id } })).toMatchObject({
            reachability: "PUBLIC",
            endpoints: { public: "127.0.0.1:51820", lan: [] },
            reachabilityMisses: 0,
            reachabilityRoundAt: null,
        });
        // With a PUBLIC hub, the other Server reaches it DIRECT and keeps it alive.
        const document = await serverMeshService.desiredFor(other.id);
        expect(document?.payload.peers).toEqual([
            expect.objectContaining({ server: "hub", path: "DIRECT", endpoint: "127.0.0.1:51820", keepalive: 25 }),
        ]);
        const pairs = await db().computeMeshPair.findMany({ where: { computeId: compute.id } });
        expect(pairs.map(({ path }) => path)).toEqual(["DIRECT"]);

        // Rounds nobody answers: the hub stays PUBLIC through two, and is NAT at the third.
        for (const [round, expected] of [
            [1, "PUBLIC"],
            [2, "PUBLIC"],
            [3, "NAT"],
        ] as const) {
            const at = new Date(now.getTime() + round * 10 * 60_000);
            await db().computeNode.update({ where: { id: hub.id }, data: { reachabilityCheckedAt: new Date(0) } });
            await serverReachabilityService.sweep(at);
            await serverReachabilityService.sweep(new Date(at.getTime() + 61_000));
            const stored = await db().computeNode.findUniqueOrThrow({ where: { id: hub.id } });
            expect([stored.reachability, stored.reachabilityMisses]).toEqual([expected, round]);
        }
    });

    it("keeps two Servers' rounds behind one address apart", async () => {
        agentTakesProbes();
        const { compute } = await createTestOrganizationAndCompute("mesh-shared-address");
        const first = await meshServer(compute.id, "first");
        const second = await meshServer(compute.id, "second");
        const now = new Date();
        await serverReachabilityService.probe({ ...probed, id: first.id, computeId: compute.id }, now);
        // A minute later the address is free again, for the other Server behind it.
        await serverReachabilityService.probe(
            { ...probed, id: second.id, computeId: compute.id },
            new Date(now.getTime() + 61_000),
        );
        const firstNonce = (await db().serverReachabilityProbe.findFirstOrThrow({ where: { serverId: first.id } }))
            .nonce;
        await serverReachabilityService.recordAnswers(first.id, [firstNonce], new Date(now.getTime() + 62_000));
        expect((await db().computeNode.findUniqueOrThrow({ where: { id: first.id } })).reachability).toBe("PUBLIC");
        expect(await db().serverReachabilityProbe.count()).toBe(2);
    });

    it("keeps the hub, and replaces a fenced one at once", async () => {
        const { compute } = await createTestOrganizationAndCompute("mesh-fence");
        const publicAt = async (id: string, address: string) =>
            db().computeNode.update({
                where: { id },
                data: { reachability: "PUBLIC", endpoints: { public: `${address}:51820`, lan: [] } },
            });
        const zulu = await meshServer(compute.id, "zulu");
        await publicAt(zulu.id, "198.51.100.9");
        const n1 = await meshServer(compute.id, "n1");
        await meshServer(compute.id, "n2");
        await serverMeshService.replan(compute.id);
        // A PUBLIC Server with a lower name arrives: the hub stays.
        const alpha = await meshServer(compute.id, "alpha");
        await publicAt(alpha.id, "198.51.100.1");
        await serverMeshService.replan(compute.id);
        expect((await db().compute.findUniqueOrThrow({ where: { id: compute.id } })).meshHubId).toBe(zulu.id);
        expect((await serverMeshService.desiredFor(n1.id))?.payload.peers).toContainEqual(
            expect.objectContaining({ server: "n2", path: "HUB", via: "zulu" }),
        );

        await db().computeNode.update({ where: { id: zulu.id }, data: { fencedAt: new Date() } });
        await serverMeshService.serverFenced(zulu.id);

        expect(await db().compute.findUniqueOrThrow({ where: { id: compute.id } })).toMatchObject({
            meshHubId: alpha.id,
            meshNextHubId: null,
        });
        const peers = (await serverMeshService.desiredFor(n1.id))?.payload.peers ?? [];
        expect(peers.map(({ server }) => server)).not.toContain("zulu");
        expect(peers).toContainEqual(expect.objectContaining({ server: "n2", path: "HUB", via: "alpha" }));
    });

    it("drops a revoked Server from every other Server's document", async () => {
        const { compute } = await createTestOrganizationAndCompute("mesh-revoke");
        const first = await meshServer(compute.id, "first");
        const second = await meshServer(compute.id, "second");
        expect((await serverMeshService.desiredFor(first.id))?.payload.peers).toHaveLength(1);

        await serverEnrollmentService.revoke(second.id);

        expect((await serverMeshService.desiredFor(first.id))?.payload.peers).toEqual([]);
        expect(await serverMeshService.desiredFor(second.id)).toBeNull();
        expect(await db().computeMeshPair.count({ where: { computeId: compute.id } })).toBe(0);
    });

    it("stores the mesh report's handshakes and advances a probe once both sides shook hands", async () => {
        const { compute } = await createTestOrganizationAndCompute("mesh-report");
        const hub = await meshServer(compute.id, "hub");
        await db().computeNode.update({
            where: { id: hub.id },
            data: { reachability: "PUBLIC", endpoints: { public: "198.51.100.1:51820", lan: [] } },
        });
        const a = await meshServer(compute.id, "lan-a", ["192.168.1.10/24"]);
        const b = await meshServer(compute.id, "lan-b", ["192.168.1.11/24"]);
        // The API's clock runs an hour ahead: a step's start is PostgreSQL's, the clock documents and reports keep.
        const before = await databaseNow();
        vi.useFakeTimers({ toFake: ["Date"], now: Date.now() + 3_600_000 });
        try {
            await serverMeshService.replan(compute.id);
        } finally {
            vi.useRealTimers();
        }
        const after = await databaseNow();
        const pairOf = async () =>
            db().computeMeshPair.findFirstOrThrow({
                where: {
                    OR: [
                        { serverAId: a.id, serverBId: b.id },
                        { serverAId: b.id, serverBId: a.id },
                    ],
                },
            });
        expect(await pairOf()).toMatchObject({ path: "HUB", step: "PROBE", target: "LAN" });
        // Between PostgreSQL's readings around the plan, which keeps milliseconds.
        const stepStart = (await pairOf()).stepStartedAt?.getTime() ?? 0;
        expect(stepStart).toBeGreaterThanOrEqual(before.getTime() - 1);
        expect(after.getTime() + 1).toBeGreaterThanOrEqual(stepStart);

        // The Agents' clocks are an hour behind: only the handshake's age within each report counts.
        const collectedAt = new Date(Date.now() - 3_600_000).toISOString();
        const report = (peer: string) => ({
            collectedAt,
            appliedRevision: null,
            peers: [
                {
                    server: peer,
                    publicKey: a.key,
                    endpoint: null,
                    lastHandshakeAt: collectedAt,
                    rxBytes: 0,
                    txBytes: 0,
                    rttMicros: null,
                },
            ],
            probes: [],
        });
        await serverMeshService.recordReport(a.id, report("lan-b"));
        expect((await pairOf()).step).toBe("PROBE");
        await serverMeshService.recordReport(b.id, report("lan-a"));
        expect(await pairOf()).toMatchObject({ path: "HUB", step: "MOVE", target: "LAN" });
        expect((await db().computeNode.findUniqueOrThrow({ where: { id: b.id } })).meshReportedAt).not.toBeNull();
    });

    it("judges a path dead only from Servers whose session and applied document are 3 minutes old, twice", async () => {
        const { compute } = await createTestOrganizationAndCompute("mesh-dead");
        const a = await meshServer(compute.id, "pub-a");
        const b = await meshServer(compute.id, "pub-b");
        for (const [server, octet] of [
            [a, 5],
            [b, 6],
        ] as const) {
            await db().computeNode.update({
                where: { id: server.id },
                data: { reachability: "PUBLIC", endpoints: { public: `198.51.100.${octet}:51820`, lan: [] } },
            });
        }
        await serverMeshService.replan(compute.id);
        const hourAgo = new Date(Date.now() - 3_600_000);
        await db().computeMeshPair.updateMany({ where: { computeId: compute.id }, data: { pathSince: hourAgo } });
        const pairOf = () => db().computeMeshPair.findFirstOrThrow({ where: { computeId: compute.id } });
        expect(await pairOf()).toMatchObject({ path: "DIRECT", deadSince: null });
        const collectedAt = new Date().toISOString();
        const stale = new Date(Date.now() - 400_000).toISOString();
        const report = (peer: { name: string; key: string }) => ({
            collectedAt,
            appliedRevision: null,
            peers: [
                {
                    server: peer.name,
                    publicKey: peer.key,
                    endpoint: null,
                    lastHandshakeAt: stale,
                    rxBytes: 0,
                    txBytes: 0,
                    rttMicros: null,
                },
            ],
            probes: [],
        });
        // Both sessions just opened, as after a reboot: their reports prove nothing yet.
        await serverMeshService.recordReport(a.id, report(b));
        await serverMeshService.recordReport(b.id, report(a));
        expect(await pairOf()).toMatchObject({ path: "DIRECT", deadSince: null });
        // An hour into both sessions and their documents, the path is noted dead, not yet condemned.
        await db().agentSession.updateMany({
            where: { serverId: { in: [a.id, b.id] } },
            data: { connectedAt: hourAgo },
        });
        for (const server of [a, b]) {
            await db().agentWork.create({
                data: {
                    serverId: server.id,
                    kind: "mesh.config",
                    source: "sha256:old",
                    revision: "sha256:old",
                    payload: {},
                    deadline: new Date(Date.now() + 3_600_000),
                    state: "SUCCEEDED",
                    finishedAt: hourAgo,
                },
            });
        }
        await serverMeshService.recordReport(a.id, report(b));
        const noted = await pairOf();
        expect(noted.path).toBe("DIRECT");
        expect(noted.deadSince).not.toBeNull();
    });
});

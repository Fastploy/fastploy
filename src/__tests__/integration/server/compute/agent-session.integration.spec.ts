import http from "node:http";
import type { AddressInfo } from "node:net";
import { PrismaPg } from "@prisma/adapter-pg";
import { PrismaClient } from "@prisma/client";
import {
    createGenerationTwoCompute,
    issueTestSetupCode,
    testChallenge,
    testHello,
    testServerIdentity,
    testWireGuardKey,
} from "@/__tests__/agent-identity-test.utils";
import { protocolV1Fixture } from "@/__tests__/agent-protocol.utils";
import { createPrismaTestContext } from "@/__tests__/prisma-test.utils";
import { AgentIdentityUtils } from "@/server/compute/agent-identity.utils";
import agentSessionService, {
    AgentSessionRefusal,
    AgentSessionRefusedError,
    type OpenSession,
} from "@/server/compute/agent-session.service";
import serverBundleService from "@/server/compute/server-bundle.service";
import serverEnrollmentService from "@/server/compute/server-enrollment.service";
import { agentWelcomeZodModel } from "@/shared/agent-protocol/v1/hello";
import { TooManyRequestsException } from "@/shared/model/service.exception.model";

const GATEWAY_KEY = "agent-session-integration-gateway-key-01";
const GATEWAY_ONE = "11111111-1111-4111-8111-111111111111";
const GATEWAY_TWO = "22222222-2222-4222-8222-222222222222";

/** A stand-in for a gateway's internal API that records each DELETE …/session it is sent. */
async function startGateway() {
    const closed: string[] = [];
    const server = http.createServer((request, response) => {
        if (request.headers.authorization !== `Bearer ${GATEWAY_KEY}`) {
            response.writeHead(401).end();
            return;
        }
        closed.push(`${request.method} ${request.url}`);
        response.writeHead(200, { "content-type": "application/json" }).end('{"closed":1}');
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const { port } = server.address() as AddressInfo;
    return { url: `http://127.0.0.1:${port}`, closed, close: () => new Promise((resolve) => server.close(resolve)) };
}

/**
 * Sessions against PostgreSQL: the AgentSession row, the challenge spent in AgentRequestNonce once on every API
 * instance, the refusal reasons, a newer session closing the older on its gateway, revocation closing it at once, and
 * the gateways' reports.
 */
describe("Agent sessions", () => {
    const ctx = createPrismaTestContext("agent-session");
    const db = () => ctx.getDataAccess().client;
    let gateways: Awaited<ReturnType<typeof startGateway>>[];

    beforeAll(async () => {
        gateways = [await startGateway(), await startGateway()];
    });
    afterAll(async () => {
        await Promise.all(gateways.map((gateway) => gateway.close()));
    });
    beforeEach(() => {
        process.env.BETTER_AUTH_SECRET = "agent-session-integration-secret";
        process.env.FP_PLATFORM_DOMAIN = "fastploy.test";
        process.env.FP_AGENT_GATEWAY_KEY = GATEWAY_KEY;
        for (const gateway of gateways) gateway.closed.length = 0;
    });

    /** An enrolled generation 2 Server and a way to ask for its sessions as its gateway would. */
    async function enrolledServer() {
        const { compute } = await createGenerationTwoCompute("sessions");
        const identity = testServerIdentity();
        const answer = await serverEnrollmentService.enroll(
            identity.enrollRequest(await issueTestSetupCode(compute.id)),
            {
                observedAddress: null,
            },
        );
        const serverId = answer.serverId;
        const request = (changes: Partial<OpenSession> & { helloChanges?: object } = {}): OpenSession => {
            const { helloChanges, ...rest } = changes;
            const challenge = rest.challenge ?? testChallenge(GATEWAY_KEY);
            const hello = rest.hello ?? testHello(serverId, identity, helloChanges);
            const bytes = Buffer.from(hello, "base64url");
            return {
                sessionId: crypto.randomUUID(),
                gateway: GATEWAY_ONE,
                gatewayUrl: gateways[0]?.url ?? "",
                serverId,
                challenge,
                hello,
                signature: identity.sign(AgentIdentityUtils.sessionMessage(challenge, serverId, bytes)),
                address: "203.0.113.40",
                ...rest,
            };
        };
        return { serverId, computeId: compute.id, identity, request };
    }

    const outcome = (promise: Promise<unknown>) =>
        promise.then(
            () => "opened",
            (error: unknown) => {
                if (error instanceof AgentSessionRefusedError) return error.reason;
                if (error instanceof AgentSessionRefusal) return error.refused;
                throw error;
            },
        );

    it("records the session, spends its challenge and welcomes the Agent", async () => {
        const { serverId, request } = await enrolledServer();
        // The running release pins Server bundle 0.63.0; the hello names the one installed, hello.json's.
        const desired = vi.spyOn(serverBundleService, "desiredVersion").mockResolvedValue("0.63.0");
        onTestFinished(() => desired.mockRestore());
        const now = new Date();
        const open = request();
        const { welcome, replaced } = await agentSessionService.open(open, now);
        expect(replaced).toEqual([]);

        expect(agentWelcomeZodModel.parse(welcome)).toEqual({
            protocol: 1,
            sessionId: open.sessionId,
            desired: {
                securityRevision: expect.stringMatching(/^[a-f0-9]{64}$/),
                // The hello named the Server's WireGuard key, so the Server is in the mesh at once.
                meshRevision: expect.stringMatching(/^sha256:[a-f0-9]{64}$/),
                bundleVersion: "0.63.0",
            },
        });
        expect(
            await db().computeNode.findUniqueOrThrow({ where: { id: serverId }, select: { bundleVersion: true } }),
        ).toEqual({ bundleVersion: "2026.12.1" });
        expect(await db().agentSession.findUniqueOrThrow({ where: { id: open.sessionId } })).toEqual({
            id: open.sessionId,
            serverId,
            gatewayInstance: GATEWAY_ONE,
            gatewayUrl: gateways[0]?.url,
            protocol: 1,
            capabilities: expect.arrayContaining(["security.report", "mesh"]),
            agentVersion: "0.8.0",
            connectedAt: now,
            renewedAt: now,
            closedAt: null,
            closeReason: null,
            address: "203.0.113.40",
        });
        expect(
            await db().computeNode.findUniqueOrThrow({
                where: { id: serverId },
                select: { wgPublicKey: true, endpoints: true },
            }),
        ).toEqual({
            wgPublicKey: testWireGuardKey(serverId),
            endpoints: { public: null, lan: ["192.168.1.20/24"] },
        });
        const random = Buffer.from(open.challenge, "base64url").subarray(8, 24).toString("base64url");
        expect(await db().agentRequestNonce.findMany({ where: { serverId } })).toEqual([
            { serverId, nonce: `challenge:${random}`, expiresAt: new Date(now.getTime() + 600_000) },
        ]);
        expect(
            await db().computeNode.findUniqueOrThrow({
                where: { id: serverId },
                select: {
                    lastSeenAt: true,
                    protocolVersion: true,
                    agentVersion: true,
                    capabilities: true,
                    cpuMillis: true,
                    memoryBytes: true,
                },
            }),
        ).toEqual({
            lastSeenAt: now,
            protocolVersion: 1,
            agentVersion: "0.8.0",
            capabilities: expect.any(Array),
            // The hello's facts: 4 CPUs and their memory, which placement claims reservations against.
            cpuMillis: 4000,
            memoryBytes: expect.any(BigInt),
        }); // An address the gateway names that is not an IP address is not kept.
        const other = request({ address: "not-an-address" });
        await agentSessionService.open(other, new Date(now.getTime() + 1000));
        expect((await db().agentSession.findUniqueOrThrow({ where: { id: other.sessionId } })).address).toBeNull();
    });

    it("forgets the installed bundle's SHA-256 once a hello names another bundle or none", async () => {
        const { serverId, request } = await enrolledServer();
        const sha256 = "e".repeat(64);
        const bundleOf = () =>
            db().computeNode.findUniqueOrThrow({
                where: { id: serverId },
                select: { bundleVersion: true, bundleSha256: true },
            });
        await agentSessionService.open(request());
        // bundle.apply installed hello.json's bundle, whose SHA-256 its source records.
        await db().computeNode.update({ where: { id: serverId }, data: { bundleSha256: sha256 } });
        await agentSessionService.open(request());
        expect(await bundleOf()).toEqual({ bundleVersion: "2026.12.1", bundleSha256: sha256 });

        // The Server lost its bundle: the next hello names none.
        const { agent } = protocolV1Fixture<{ agent: object }>("hello.json");
        await agentSessionService.open(request({ helloChanges: { agent: { ...agent, bundle: null } } }));
        expect(await bundleOf()).toEqual({ bundleVersion: null, bundleSha256: null });

        // A bundle installed by hand, another than the one recorded.
        await db().computeNode.update({ where: { id: serverId }, data: { bundleSha256: sha256 } });
        await agentSessionService.open(request());
        expect(await bundleOf()).toEqual({ bundleVersion: "2026.12.1", bundleSha256: null });
    });

    it("sends every document again to an Agent whose hello names other capabilities, as after its update", async () => {
        const { serverId, request } = await enrolledServer();
        const { capabilities } = protocolV1Fixture<{ capabilities: string[] }>("hello.json");
        const applied = {
            securityAppliedRevision: "sha256:security",
            meshAppliedRevision: "sha256:mesh",
            workloadsAppliedRevision: "sha256:workloads",
            netAppliedRevision: "sha256:net",
            proxyAppliedRevision: "sha256:proxy",
            storageAppliedRevision: "sha256:storage",
        };
        const revisions = () =>
            db().computeNode.findUniqueOrThrow({
                where: { id: serverId },
                select: Object.fromEntries(Object.keys(applied).map((key) => [key, true])),
            });
        await agentSessionService.open(request());
        // Its documents applied, or refused for a capability its Agent lacked, which counts as applied.
        await db().computeNode.update({ where: { id: serverId }, data: applied });
        await agentSessionService.open(request());
        expect(await revisions()).toEqual(applied);

        // The updated Agent can do more, and may not read the documents the older one kept.
        await agentSessionService.open(request({ helloChanges: { capabilities: [...capabilities, "wal.streams"] } }));
        expect(await revisions()).toEqual(Object.fromEntries(Object.keys(applied).map((key) => [key, null])));
    });

    it("opens the session of an Agent that names no lost documents, as one that waits for its update", async () => {
        const { serverId, request } = await enrolledServer();
        await agentSessionService.open(request());
        await db().computeNode.update({ where: { id: serverId }, data: { meshAppliedRevision: "sha256:mesh" } });
        expect(await outcome(agentSessionService.open(request({ helloChanges: { lostDocuments: undefined } })))).toBe(
            "opened",
        );
        expect(
            await outcome(agentSessionService.open(request({ helloChanges: { lostDocuments: ["task.run"] } }))),
        ).toBe("hello");
        expect(await db().computeNode.findUniqueOrThrow({ where: { id: serverId } })).toMatchObject({
            meshAppliedRevision: "sha256:mesh",
        });
    });

    it("refuses each invalid session for its reason, and writes nothing for it", async () => {
        const { serverId, identity, request } = await enrolledServer();
        const other = testServerIdentity();
        const stale = new Date(Date.now() - 200_000);

        expect(
            await outcome(agentSessionService.open(request({ challenge: testChallenge("another-key-".repeat(4)) }))),
        ).toBe("challenge");
        expect(await outcome(agentSessionService.open(request({ challenge: testChallenge(GATEWAY_KEY, stale) })))).toBe(
            "challenge",
        );
        expect(await outcome(agentSessionService.open(request({ gatewayUrl: "https://gateway.example.com" })))).toBe(
            "gateway",
        );
        expect(await outcome(agentSessionService.open(request({ serverId: crypto.randomUUID() })))).toBe("unknown");
        const signedByOther = request();
        const bytes = Buffer.from(signedByOther.hello, "base64url");
        signedByOther.signature = other.sign(
            AgentIdentityUtils.sessionMessage(signedByOther.challenge, serverId, bytes),
        );
        expect(await outcome(agentSessionService.open(signedByOther))).toBe("signature");
        // Signed by the Server, but naming other keys or another Server than the one it opens.
        expect(await outcome(agentSessionService.open(request({ hello: testHello(serverId, other) })))).toBe("hello");
        expect(
            await outcome(agentSessionService.open(request({ hello: testHello(crypto.randomUUID(), identity) }))),
        ).toBe("hello");
        expect(
            await outcome(agentSessionService.open(request({ hello: Buffer.from("{").toString("base64url") }))),
        ).toBe("hello");

        expect(await db().agentSession.count()).toBe(0);
        expect(await db().agentRequestNonce.count()).toBe(0);
    });

    it("spends the challenge of a session it refuses on purpose, so a replay of it is refused as replayed", async () => {
        const revoked = await enrolledServer();
        await serverEnrollmentService.revoke(revoked.serverId);
        const old = await enrolledServer();
        const captured = [revoked.request(), old.request({ helloChanges: { minProtocol: 2, protocol: 2 } })];

        expect(await outcome(agentSessionService.open(captured[0] as OpenSession))).toBe("revoked");
        expect(await outcome(agentSessionService.open(captured[1] as OpenSession))).toBe("protocol");
        // Replayed within the challenge's 60 seconds, each is refused before it is counted against the Server's limit.
        for (const upgrade of captured) {
            for (let replay = 0; replay < 30; replay++) {
                expect(await outcome(agentSessionService.open({ ...upgrade, sessionId: crypto.randomUUID() }))).toBe(
                    "replayed",
                );
            }
        }
        expect(await outcome(agentSessionService.open(old.request()))).toBe("opened");
        expect(await db().agentRequestNonce.count({ where: { serverId: revoked.serverId } })).toBe(1);
        expect(await db().agentSession.count({ where: { serverId: revoked.serverId } })).toBe(0);
    });

    it("stops renewing the session of a Server revoked or fenced before its session was closed", async () => {
        const revoked = await enrolledServer();
        const fenced = await enrolledServer();
        const opened = new Date(Date.now() - 60_000);
        const sessions = [revoked.request(), fenced.request()];
        for (const session of sessions) await agentSessionService.open(session, opened);
        // The revocation committed, but its process stopped before it closed the session, here and on its gateway.
        await db().computeNode.update({ where: { id: revoked.serverId }, data: { revokedAt: new Date() } });
        // Fencing revokes too; the session is closed as fenced.
        await db().computeNode.update({
            where: { id: fenced.serverId },
            data: { fencedAt: new Date(), revokedAt: new Date() },
        });

        const ids = sessions.map(({ sessionId }) => sessionId);
        const now = new Date();
        expect(await agentSessionService.report(GATEWAY_ONE, ids, [], now)).toEqual({ closed: ids });
        // The gateway closes them and reports them ended; their history keeps why they were closed.
        await agentSessionService.report(GATEWAY_ONE, [], ids, new Date(now.getTime() + 1_000));
        const rows = await db().agentSession.findMany({
            where: { id: { in: ids } },
            select: { id: true, renewedAt: true, closedAt: true, closeReason: true },
        });
        expect(rows.find(({ id }) => id === ids[0])).toEqual({
            id: ids[0],
            renewedAt: opened,
            closedAt: now,
            closeReason: "revoked",
        });
        expect(rows.find(({ id }) => id === ids[1])).toEqual({
            id: ids[1],
            renewedAt: opened,
            closedAt: now,
            closeReason: "fenced",
        });
    });

    it("closes the sessions of a Compute's Servers on their gateways before the Compute is deleted", async () => {
        const removed = await enrolledServer();
        const kept = await enrolledServer();
        const removedSession = removed.request();
        const keptSession = kept.request();
        await agentSessionService.open(removedSession);
        await agentSessionService.open(keptSession);

        await agentSessionService.closeCompute(removed.computeId);
        expect(gateways[0]?.closed).toEqual([`DELETE /server/${removed.serverId}/session?gateway=${GATEWAY_ONE}`]);
        expect(
            await db().agentSession.findMany({
                where: { id: { in: [removedSession.sessionId, keptSession.sessionId] } },
                select: { id: true, closeReason: true },
                orderBy: { connectedAt: "asc" },
            }),
        ).toEqual([
            { id: removedSession.sessionId, closeReason: "removed" },
            { id: keptSession.sessionId, closeReason: null },
        ]);
    });

    it("refuses a revoked or fenced Server with the reason it acts on", async () => {
        const fenced = await enrolledServer();
        await db().computeNode.update({
            where: { id: fenced.serverId },
            data: { fencedAt: new Date(), revokedAt: new Date() },
        });
        expect(await outcome(agentSessionService.open(fenced.request()))).toBe("fenced");

        const revoked = await enrolledServer();
        await serverEnrollmentService.revoke(revoked.serverId);
        expect(await outcome(agentSessionService.open(revoked.request()))).toBe("revoked");
        expect(await db().agentSession.count()).toBe(0);
    });

    it("spends a challenge once, on every API instance and for every Server", async () => {
        const { request } = await enrolledServer();
        const first = request();
        expect(await outcome(agentSessionService.open(first))).toBe("opened");
        expect(await outcome(agentSessionService.open({ ...first, sessionId: crypto.randomUUID() }))).toBe("replayed");

        const secondInstance = new PrismaClient({ adapter: new PrismaPg({ connectionString: ctx.databaseUrl }) });
        const firstInstance = ctx.getDataAccess().client;
        ctx.getDataAccess().client = secondInstance;
        try {
            expect(await outcome(agentSessionService.open({ ...first, sessionId: crypto.randomUUID() }))).toBe(
                "replayed",
            );
            // Another Server signing the same challenge does not get a second session from it either.
            const another = await enrolledServer();
            expect(await outcome(agentSessionService.open(another.request({ challenge: first.challenge })))).toBe(
                "replayed",
            );
            expect(await outcome(agentSessionService.open(another.request()))).toBe("opened");
        } finally {
            ctx.getDataAccess().client = firstInstance;
            await secondInstance.$disconnect();
        }
    });

    it("closes the older session when a newer opens, on the older's gateway", async () => {
        const { serverId, request } = await enrolledServer();
        const older = request();
        await agentSessionService.open(older);
        const newer = request({ gateway: GATEWAY_TWO, gatewayUrl: gateways[1]?.url ?? "" });
        expect((await agentSessionService.open(newer)).replaced).toEqual([older.sessionId]);

        expect(
            await db().agentSession.findMany({
                where: { serverId },
                select: { id: true, closedAt: true, closeReason: true },
                orderBy: { connectedAt: "asc" },
            }),
        ).toEqual([
            { id: older.sessionId, closedAt: expect.any(Date), closeReason: "replaced" },
            { id: newer.sessionId, closedAt: null, closeReason: null },
        ]);
        await vi.waitFor(() =>
            expect(gateways[0]?.closed).toEqual([
                `DELETE /server/${serverId}/session?session=${older.sessionId}&gateway=${GATEWAY_ONE}`,
            ]),
        );
        expect(gateways[1]?.closed).toEqual([]);
        // PostgreSQL itself refuses a second open session of one Server.
        await expect(
            db().agentSession.create({
                data: {
                    id: crypto.randomUUID(),
                    serverId,
                    gatewayInstance: GATEWAY_ONE,
                    gatewayUrl: "http://127.0.0.1:1",
                    protocol: 1,
                    capabilities: [],
                    agentVersion: "0.8.0",
                    connectedAt: new Date(),
                    renewedAt: new Date(),
                },
            }),
        ).rejects.toThrow();
    });

    it("keeps one open session when two sessions of a Server open at once", async () => {
        const { serverId, request } = await enrolledServer();
        const results = await Promise.allSettled([
            agentSessionService.open(request()),
            agentSessionService.open(request()),
        ]);
        expect(results.map(({ status }) => status)).toEqual(["fulfilled", "fulfilled"]);
        expect(await db().agentSession.count({ where: { serverId, closedAt: null } })).toBe(1);
        expect(await db().agentSession.count({ where: { serverId, closeReason: "replaced" } })).toBe(1);
    });

    it("closes a revoked Server's session on its gateway before revocation returns", async () => {
        const { serverId, request } = await enrolledServer();
        const open = request();
        await agentSessionService.open(open);

        const started = Date.now();
        await serverEnrollmentService.revoke(serverId);
        expect(Date.now() - started).toBeLessThan(1_000);
        expect(gateways[0]?.closed).toEqual([`DELETE /server/${serverId}/session?gateway=${GATEWAY_ONE}`]);
        expect(await db().agentSession.findUniqueOrThrow({ where: { id: open.sessionId } })).toMatchObject({
            closedAt: expect.any(Date),
            closeReason: "revoked",
        });
    });

    it("keeps revocation within a second when a gateway does not answer", async () => {
        const { serverId, request } = await enrolledServer();
        const silent = http.createServer(() => undefined);
        await new Promise<void>((resolve) => silent.listen(0, "127.0.0.1", resolve));
        try {
            const url = `http://127.0.0.1:${(silent.address() as AddressInfo).port}`;
            await agentSessionService.open(request({ gatewayUrl: url }));
            const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
            onTestFinished(() => warn.mockRestore());
            const started = Date.now();
            await serverEnrollmentService.revoke(serverId);
            expect(Date.now() - started).toBeLessThan(1_500);
            expect(warn).toHaveBeenCalledWith("[Agent sessions] A gateway kept a session open.", expect.any(Error));
            // The gateway learns it at its next report.
            const [session] = await db().agentSession.findMany({ where: { serverId } });
            expect(await agentSessionService.report(GATEWAY_ONE, [session?.id ?? ""], [])).toEqual({
                closed: [session?.id],
            });
        } finally {
            silent.closeAllConnections();
            await new Promise((resolve) => silent.close(resolve));
        }
    });

    it("closes the sessions a gateway reports ended, renews its live ones and names those closed here", async () => {
        const one = await enrolledServer();
        const two = await enrolledServer();
        const three = await enrolledServer();
        const opened = new Date(Date.now() - 60_000);
        const sessions = [one.request(), two.request(), three.request({ gateway: GATEWAY_TWO })];
        for (const session of sessions) await agentSessionService.open(session, opened);
        const [ended, live, otherGateway] = sessions.map(({ sessionId }) => sessionId) as [string, string, string];
        const closedHere = crypto.randomUUID();

        // Two minutes after the other gateway last renewed its session: still not this gateway's to end, nor to judge
        // lost; only the sweep does.
        const now = new Date(opened.getTime() + 120_000);
        expect(await agentSessionService.report(GATEWAY_ONE, [live, closedHere], [ended, otherGateway], now)).toEqual({
            closed: [closedHere],
        });
        const rows = await db().agentSession.findMany({ select: { id: true, renewedAt: true, closeReason: true } });
        expect(rows.find(({ id }) => id === ended)).toMatchObject({ closeReason: "disconnected" });
        expect(rows.find(({ id }) => id === live)).toMatchObject({ renewedAt: now, closeReason: null });
        expect(rows.find(({ id }) => id === otherGateway)).toMatchObject({ renewedAt: opened, closeReason: null });
        expect(
            (await db().computeNode.findUniqueOrThrow({ where: { id: two.serverId }, select: { lastSeenAt: true } }))
                .lastSeenAt,
        ).toEqual(now);

        // The other gateway stopped reporting: 90 seconds after its last renewal, the sweep closes its session as lost.
        const later = new Date(now.getTime() + 1_000);
        await agentSessionService.sweep(later);
        expect(await db().agentSession.findUniqueOrThrow({ where: { id: otherGateway } })).toMatchObject({
            closeReason: "lost",
        });
        expect(await db().agentSession.findUniqueOrThrow({ where: { id: live } })).toMatchObject({ closedAt: null });
        // A week later the closed ones are gone.
        await agentSessionService.sweep(new Date(later.getTime() + 7 * 24 * 3_600_000 + 1));
        expect(await db().agentSession.findMany({ select: { id: true } })).toEqual([{ id: live }]);
    });

    it("lets one Server open 30 sessions a minute", async () => {
        const { request } = await enrolledServer();
        const outcomes = [];
        for (let attempt = 0; attempt < 31; attempt++) {
            outcomes.push(
                await agentSessionService.open(request()).then(
                    () => "opened",
                    (error: unknown) => (error instanceof TooManyRequestsException ? "limited" : error),
                ),
            );
        }
        expect(outcomes).toEqual([...Array(30).fill("opened"), "limited"]);
    });

    it("spends no session of the limit on a replayed challenge", async () => {
        const { request } = await enrolledServer();
        const captured = request();
        expect(await outcome(agentSessionService.open(captured))).toBe("opened");
        for (let replay = 0; replay < 40; replay++) {
            expect(await outcome(agentSessionService.open({ ...captured, sessionId: crypto.randomUUID() }))).toBe(
                "replayed",
            );
        }
        expect(await outcome(agentSessionService.open(request()))).toBe("opened");
    });

    it("reopens a session lost while the control plane could not hear its gateway, once the gateway reports it", async () => {
        const { request } = await enrolledServer();
        const opened = new Date(Date.now() - 300_000);
        const open = request({ challenge: testChallenge(GATEWAY_KEY, opened) });
        await agentSessionService.open(open, opened);
        // The worker's sweep ran while the API was down, so no report renewed it.
        await agentSessionService.sweep(new Date(opened.getTime() + 120_000));
        expect(await db().agentSession.findUniqueOrThrow({ where: { id: open.sessionId } })).toMatchObject({
            closeReason: "lost",
        });

        const back = new Date();
        expect(await agentSessionService.report(GATEWAY_ONE, [open.sessionId], [], back)).toEqual({ closed: [] });
        expect(await db().agentSession.findUniqueOrThrow({ where: { id: open.sessionId } })).toMatchObject({
            closedAt: null,
            closeReason: null,
            renewedAt: back,
        });
        // Only its own gateway brings it back.
        await agentSessionService.sweep(new Date(back.getTime() + 91_000));
        expect(await agentSessionService.report(GATEWAY_TWO, [open.sessionId], [], new Date())).toEqual({
            closed: [open.sessionId],
        });
    });

    it("does not reopen a lost session of a revoked Server, or of a Server with a newer session", async () => {
        const revoked = await enrolledServer();
        const replaced = await enrolledServer();
        const opened = new Date(Date.now() - 300_000);
        const lostOfRevoked = revoked.request({ challenge: testChallenge(GATEWAY_KEY, opened) });
        const lostOfReplaced = replaced.request({ challenge: testChallenge(GATEWAY_KEY, opened) });
        await agentSessionService.open(lostOfRevoked, opened);
        await agentSessionService.open(lostOfReplaced, opened);
        await agentSessionService.sweep(new Date(opened.getTime() + 120_000));
        await serverEnrollmentService.revoke(revoked.serverId);
        await agentSessionService.open(replaced.request({ gateway: GATEWAY_TWO }));

        const live = [lostOfRevoked.sessionId, lostOfReplaced.sessionId];
        expect(await agentSessionService.report(GATEWAY_ONE, live, [])).toEqual({ closed: live });
        expect(await db().agentSession.count({ where: { id: { in: live }, closedAt: null } })).toBe(0);
    });

    it("tells a lost session's gateway at once when its Server is revoked", async () => {
        const { serverId, request } = await enrolledServer();
        const opened = new Date(Date.now() - 300_000);
        await agentSessionService.open(request({ challenge: testChallenge(GATEWAY_KEY, opened) }), opened);
        await agentSessionService.sweep(new Date(opened.getTime() + 120_000));

        await serverEnrollmentService.revoke(serverId);
        expect(gateways[0]?.closed).toEqual([`DELETE /server/${serverId}/session?gateway=${GATEWAY_ONE}`]);
    });

    it("replaces a recently lost session too, which may still be live on its gateway", async () => {
        const { serverId, request } = await enrolledServer();
        const opened = new Date(Date.now() - 200_000);
        const lost = request({ challenge: testChallenge(GATEWAY_KEY, opened) });
        await agentSessionService.open(lost, opened);
        await agentSessionService.sweep(new Date(opened.getTime() + 120_000));

        const newer = request({ gateway: GATEWAY_TWO, gatewayUrl: gateways[1]?.url ?? "" });
        expect((await agentSessionService.open(newer)).replaced).toEqual([lost.sessionId]);
        await vi.waitFor(() =>
            expect(gateways[0]?.closed).toEqual([
                `DELETE /server/${serverId}/session?session=${lost.sessionId}&gateway=${GATEWAY_ONE}`,
            ]),
        );
        expect(await db().agentSession.findUniqueOrThrow({ where: { id: lost.sessionId } })).toMatchObject({
            closeReason: "replaced",
        });
    });

    it("leaves a session lost long ago to the sweep, and asks its gateway nothing", async () => {
        const revoked = await enrolledServer();
        const reconnected = await enrolledServer();
        const opened = new Date(Date.now() - 3_600_000);
        for (const { request } of [revoked, reconnected]) {
            await agentSessionService.open(request({ challenge: testChallenge(GATEWAY_KEY, opened) }), opened);
        }
        await agentSessionService.sweep(new Date(opened.getTime() + 120_000));
        const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
        onTestFinished(() => warn.mockRestore());

        await serverEnrollmentService.revoke(revoked.serverId);
        expect((await agentSessionService.open(reconnected.request())).replaced).toEqual([]);
        expect(gateways[0]?.closed).toEqual([]);
        expect(warn).not.toHaveBeenCalled();
    });

    it("never fails an open that races a report reopening the Server's lost session", async () => {
        for (let round = 0; round < 8; round++) {
            const { serverId, request } = await enrolledServer();
            const opened = new Date(Date.now() - 200_000);
            const lost = request({ challenge: testChallenge(GATEWAY_KEY, opened) });
            await agentSessionService.open(lost, opened);
            await agentSessionService.sweep(new Date(opened.getTime() + 120_000));

            const [opening, reporting] = await Promise.allSettled([
                agentSessionService.open(request({ gateway: GATEWAY_TWO })),
                agentSessionService.report(GATEWAY_ONE, [lost.sessionId], []),
            ]);
            expect([opening.status, reporting.status]).toEqual(["fulfilled", "fulfilled"]);
            expect(await db().agentSession.count({ where: { serverId, closedAt: null } })).toBe(1);
        }
    });

    it("renews a Server's last contact from reports at most once a minute", async () => {
        const { serverId, request } = await enrolledServer();
        const opened = new Date(Date.now() - 300_000);
        const open = request({ challenge: testChallenge(GATEWAY_KEY, opened) });
        await agentSessionService.open(open, opened);
        const lastSeen = async () =>
            (await db().computeNode.findUniqueOrThrow({ where: { id: serverId }, select: { lastSeenAt: true } }))
                .lastSeenAt;

        const first = new Date(opened.getTime() + 61_000);
        await agentSessionService.report(GATEWAY_ONE, [open.sessionId], [], first);
        expect(await lastSeen()).toEqual(first);
        await agentSessionService.report(GATEWAY_ONE, [open.sessionId], [], new Date(first.getTime() + 20_000));
        expect(await lastSeen()).toEqual(first);
        const minuteLater = new Date(first.getTime() + 61_000);
        await agentSessionService.report(GATEWAY_ONE, [open.sessionId], [], minuteLater);
        expect(await lastSeen()).toEqual(minuteLater);
    });

    it("warns when a gateway refuses a close as meant for another, and never follows a redirect", async () => {
        const { serverId, request } = await enrolledServer();
        const followed: string[] = [];
        const target = http.createServer((incoming, response) => {
            followed.push(incoming.url ?? "");
            response.end();
        });
        const answers = [409, 307];
        const gateway = http.createServer((_incoming, response) => {
            const status = answers.shift() ?? 200;
            response.writeHead(status, status === 307 ? { location: `http://127.0.0.1:${port(target)}/x` } : {}).end();
        });
        const port = (server: http.Server) => (server.address() as AddressInfo).port;
        await new Promise<void>((resolve) => target.listen(0, "127.0.0.1", resolve));
        await new Promise<void>((resolve) => gateway.listen(0, "127.0.0.1", resolve));
        try {
            const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
            onTestFinished(() => warn.mockRestore());
            const url = `http://127.0.0.1:${port(gateway)}`;
            await agentSessionService.open(request({ gatewayUrl: url }));
            await agentSessionService.closeServer(serverId, "revoked");
            expect(warn).toHaveBeenLastCalledWith(
                "[Agent sessions] A gateway kept a session open.",
                expect.objectContaining({ message: expect.stringContaining("409") }),
            );
            await db().agentSession.updateMany({ where: { serverId }, data: { closedAt: null, closeReason: null } });
            await agentSessionService.closeServer(serverId, "revoked");
            expect(warn).toHaveBeenCalledTimes(2);
            expect(followed).toEqual([]);
        } finally {
            await new Promise((resolve) => gateway.close(resolve));
            await new Promise((resolve) => target.close(resolve));
        }
    });
});

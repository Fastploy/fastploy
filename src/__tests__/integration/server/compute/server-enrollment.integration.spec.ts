import { PrismaPg } from "@prisma/adapter-pg";
import { PrismaClient } from "@prisma/client";
import {
    createGenerationTwoCompute,
    issueTestSetupCode,
    testServerIdentity,
} from "@/__tests__/agent-identity-test.utils";
import { createPrismaTestContext, createTestOrganizationAndCompute } from "@/__tests__/prisma-test.utils";
import { AgentIdentityUtils } from "@/server/compute/agent-identity.utils";
import agentRequestService, { AgentRequestRefusedError } from "@/server/compute/agent-request.service";
import { MeshAddressUtils } from "@/server/compute/mesh-address.utils";
import serverEnrollmentService from "@/server/compute/server-enrollment.service";
import { EnrollmentRefusedError } from "@/server/compute/server-enrollment.utils";
import type { AgentEnrollRequest } from "@/shared/agent-protocol/v1/enroll";

/**
 * Enrollment and signed requests against PostgreSQL: a setup code enrolls once, only proofs the identity key signed are
 * accepted, only public keys are stored, and a nonce is accepted once on every API instance.
 */
describe("Server enrollment with protocol 1", () => {
    const ctx = createPrismaTestContext("server-enrollment");
    const context = { observedAddress: "203.0.113.5" };
    const SETUP_CODE_REFUSED = "The setup code is invalid, expired or already used.";
    const db = () => ctx.getDataAccess().client;

    beforeEach(() => {
        process.env.BETTER_AUTH_SECRET = "server-enrollment-integration-secret";
        process.env.FP_PLATFORM_DOMAIN = "fastploy.test";
    });

    const refusal = (promise: Promise<unknown>) =>
        promise.then(
            () => "enrolled",
            (error: unknown) => (error instanceof EnrollmentRefusedError ? error.message : error),
        );
    const enroll = (request: AgentEnrollRequest, at?: Date) =>
        serverEnrollmentService.enroll(request, { ...context, now: at });
    const withHostname = (request: AgentEnrollRequest, hostname: string) => ({
        ...request,
        facts: { ...request.facts, hostname },
    });
    async function enrollNew(computeId: string, hostname: string, at?: Date) {
        const server = testServerIdentity();
        const setupCode = await issueTestSetupCode(computeId, new Date(Date.now() + 24 * 3_600_000));
        const request = withHostname(server.enrollRequest(setupCode), hostname);
        return { server, request, answer: await enroll(request, at) };
    }

    it("enrolls a Server with its public keys only, and spends the setup code", async () => {
        const { compute } = await createGenerationTwoCompute("enrollment");
        const setupCode = await issueTestSetupCode(compute.id);
        const server = testServerIdentity();

        const answer = await enroll(server.enrollRequest(setupCode));

        expect(answer).toEqual({
            serverId: expect.any(String),
            computeId: compute.id,
            name: "home-vm-2",
            meshAddress: expect.stringMatching(/^10\.(19[2-9]|2[0-4]\d|25[0-5])\.\d{1,3}\.1\/24$/),
            bundleVersion: null,
        });
        const token = await db().computeRegistrationToken.findFirstOrThrow({ where: { computeId: compute.id } });
        const stored = await db().computeNode.findUniqueOrThrow({ where: { id: answer.serverId } });
        expect(stored).toMatchObject({
            generation: 2,
            status: "ENROLLING",
            architecture: "arm64",
            identityPublicKey: server.identityKey,
            sealingPublicKey: server.sealingKey,
            protocolVersion: 1,
            enrollmentTokenId: token.id,
            observedPublicIpv4: "203.0.113.5",
            agentCredentialHash: null,
            privateIp: null,
            revokedAt: null,
        });
        // The roles and facts the setup code and the request named: by default an Apps Server taking web traffic.
        expect(stored).toMatchObject({ roles: ["general", "ingress"], osVersion: "ubuntu 26.04" });
        // Nothing but public keys and their signatures: no private key ever reaches the control plane.
        expect(JSON.stringify(stored)).not.toMatch(/PRIVATE KEY|AGE-SECRET-KEY/);
        expect(token.usedAt).not.toBeNull();
    });

    it("joins a Server with the roles its setup code was issued for", async () => {
        const { compute } = await createGenerationTwoCompute("roles");
        const setupCode = await serverEnrollmentService.issueSetupCode(compute.id, ["general"]);

        const answer = await enroll(testServerIdentity().enrollRequest(setupCode));

        const stored = await db().computeNode.findUniqueOrThrow({ where: { id: answer.serverId } });
        expect(stored.roles).toEqual(["general"]);
    });

    describe("names", () => {
        it("names every Server by its hostname", async () => {
            const { compute } = await createGenerationTwoCompute("names");
            await enrollNew(compute.id, "home-vm-2");
            const { answer } = await enrollNew(compute.id, "Test-Bed-2.example.com");

            expect(answer.name).toBe("test-bed-2");
            const stored = await db().computeNode.findUniqueOrThrow({ where: { id: answer.serverId } });
            expect(stored.roles).toEqual(["general", "ingress"]);
        });

        it("lets a replaced machine enroll again under the name its revoked Server had", async () => {
            const { compute } = await createGenerationTwoCompute("rename");
            await enrollNew(compute.id, "first");
            const old = await enrollNew(compute.id, "home-vm-2");
            await serverEnrollmentService.revoke(old.answer.serverId);

            const again = await enrollNew(compute.id, "home-vm-2");

            expect(again.answer.name).toBe("home-vm-2");
            expect(await db().computeNode.findUnique({ where: { id: old.answer.serverId } })).toBeNull();
        });
    });

    describe("a retry", () => {
        it("answers again only for the same code and both of the same keys", async () => {
            const { compute } = await createGenerationTwoCompute("retry");
            const setupCode = await issueTestSetupCode(compute.id);
            const server = testServerIdentity();
            const answer = await enroll(server.enrollRequest(setupCode));
            // Another Server enrolled in between does not change the answer.
            await enrollNew(compute.id, "second");

            await expect(enroll(server.enrollRequest(setupCode))).resolves.toEqual(answer);
            const otherSealingKey = testServerIdentity().sealingKey;
            const resealed = server.enrollRequest(setupCode, { sealingKey: otherSealingKey });
            const vouched = {
                ...resealed,
                sealingKeySignature: server.sign(
                    AgentIdentityUtils.sealingKeyMessage(server.identityKey, otherSealingKey),
                ),
                proof: server.sign(
                    AgentIdentityUtils.enrollmentMessage(setupCode, server.identityKey, otherSealingKey),
                ),
            };
            expect(await refusal(enroll(vouched))).toBe(SETUP_CODE_REFUSED);
            expect(await refusal(enroll(testServerIdentity().enrollRequest(setupCode)))).toBe(SETUP_CODE_REFUSED);
            const stored = await db().computeNode.findUniqueOrThrow({ where: { id: answer.serverId } });
            expect(stored.sealingPublicKey).toBe(server.sealingKey);
        });

        it("answers again after the code expired, since a lost answer may be retried at any time", async () => {
            const { compute } = await createGenerationTwoCompute("retry-expired");
            const setupCode = await issueTestSetupCode(compute.id);
            const server = testServerIdentity();
            const answer = await enroll(server.enrollRequest(setupCode));
            const later = new Date(Date.now() + 2 * 3_600_000);

            await expect(enroll(server.enrollRequest(setupCode), later)).resolves.toEqual(answer);
            expect(await refusal(enroll(testServerIdentity().enrollRequest(setupCode), later))).toBe(
                SETUP_CODE_REFUSED,
            );
            // The Compute's and the Organization's refusals still stand.
            await db().compute.update({ where: { id: compute.id }, data: { status: "DECOMMISSIONING" } });
            expect(await refusal(enroll(server.enrollRequest(setupCode), later))).toBe(
                "This Compute is being removed.",
            );
        });

        it("refuses another used code of the same Compute, and any code of a revoked Server", async () => {
            const { compute } = await createGenerationTwoCompute("retry-other");
            const server = testServerIdentity();
            const setupCode = await issueTestSetupCode(compute.id);
            const answer = await enroll(server.enrollRequest(setupCode));
            const other = await enrollNew(compute.id, "other");

            expect(await refusal(enroll(server.enrollRequest(other.request.setupCode)))).toBe(SETUP_CODE_REFUSED);
            await serverEnrollmentService.revoke(answer.serverId);
            expect(await refusal(enroll(server.enrollRequest(setupCode)))).toBe(SETUP_CODE_REFUSED);
        });
    });

    it("lets only one of two Servers racing for one setup code enroll", async () => {
        const { compute } = await createGenerationTwoCompute("race");
        const setupCode = await issueTestSetupCode(compute.id);
        const [one, two] = [testServerIdentity(), testServerIdentity()];

        const results = await Promise.allSettled([
            enroll(one.enrollRequest(setupCode)),
            enroll(withHostname(two.enrollRequest(setupCode), "home-vm-3")),
        ]);

        expect(results.map(({ status }) => status).sort()).toEqual(["fulfilled", "rejected"]);
        expect(await db().computeNode.count()).toBe(1);
    });

    it("refuses a sealing key that is not an age recipient, even one its identity key vouches for", async () => {
        const { compute } = await createGenerationTwoCompute("sealing");
        const setupCode = await issueTestSetupCode(compute.id);
        const server = testServerIdentity();
        const broken = `${server.sealingKey.slice(0, -1)}${server.sealingKey.endsWith("q") ? "p" : "q"}`;
        const request = {
            ...server.enrollRequest(setupCode),
            sealingKey: broken,
            sealingKeySignature: server.sign(AgentIdentityUtils.sealingKeyMessage(server.identityKey, broken)),
            proof: server.sign(AgentIdentityUtils.enrollmentMessage(setupCode, server.identityKey, broken)),
        };
        expect(await refusal(enroll(request))).toBe("The sealing key is not an age X25519 recipient.");
    });

    it("refuses a proof the identity key did not make over this setup code, before it looks at the code", async () => {
        const { compute } = await createGenerationTwoCompute("proofs");
        const setupCode = await issueTestSetupCode(compute.id);
        const server = testServerIdentity();
        const other = testServerIdentity();
        const proofOfAnotherCode = server.sign(
            AgentIdentityUtils.enrollmentMessage("FP-AAAA-BBBB-CCCC-DDDD", server.identityKey, server.sealingKey),
        );

        for (const overrides of [
            { proof: proofOfAnotherCode },
            { proof: other.enrollRequest(setupCode).proof },
            { sealingKey: other.sealingKey },
            { sealingKeySignature: other.enrollRequest(setupCode).sealingKeySignature },
            { identityKey: other.identityKey },
        ]) {
            expect(await refusal(enroll(server.enrollRequest(setupCode, overrides)))).toBe(
                "The enrollment proof does not verify.",
            );
        }
        const token = await db().computeRegistrationToken.findFirstOrThrow({ where: { computeId: compute.id } });
        expect([token.usedAt, await db().computeNode.count()]).toEqual([null, 0]);
    });

    it("refuses a code that is expired, unknown, of another generation, or of a Compute or Organization that cannot take Servers", async () => {
        const server = testServerIdentity();
        const { compute, organization } = await createGenerationTwoCompute("gates");
        const { compute: generationOne } = await createTestOrganizationAndCompute("generation-one");
        const removing = (await createGenerationTwoCompute("removing")).compute;
        await db().compute.update({ where: { id: removing.id }, data: { status: "DECOMMISSIONING" } });
        const suspended = await createGenerationTwoCompute("suspended");
        await db().organization.update({
            where: { id: suspended.organization.id },
            data: { platformStatus: "SUSPENDED" },
        });

        const cases: [Promise<string>, string][] = [
            [issueTestSetupCode(compute.id, new Date(Date.now() - 1000)), SETUP_CODE_REFUSED],
            [Promise.resolve("FP-2222-3333-4444-5555"), SETUP_CODE_REFUSED],
            [Promise.resolve("not a code"), SETUP_CODE_REFUSED],
            [issueTestSetupCode(generationOne.id), "This setup code is not for this Agent."],
            [issueTestSetupCode(removing.id), "This Compute is being removed."],
            [issueTestSetupCode(suspended.compute.id), "This Organization is suspended."],
        ];
        for (const [code, reason] of cases) {
            expect(await refusal(enroll(server.enrollRequest(await code)))).toBe(reason);
        }
        expect(organization.id).toBeDefined();
        expect(await db().computeNode.count()).toBe(0);
    });

    it("refuses a taken name, a hostname that cannot name a Node, and an identity enrolled in another Compute", async () => {
        const { compute } = await createGenerationTwoCompute("names");
        const first = await enrollNew(compute.id, "home-vm-2");
        const server = testServerIdentity();
        const setupCode = await issueTestSetupCode(compute.id);

        expect(await refusal(enroll(server.enrollRequest(setupCode)))).toBe(
            "A Server named home-vm-2 is already in this Compute.",
        );
        expect(await refusal(enroll(withHostname(server.enrollRequest(setupCode), "under_score")))).toMatch(
            /cannot name a Server/,
        );
        const { compute: other } = await createGenerationTwoCompute("names-other");
        const again = first.server.enrollRequest(await issueTestSetupCode(other.id));
        expect(await refusal(enroll(again))).toBe("This Server's identity is already enrolled.");
        // The refused enrollments left their setup codes unspent.
        expect(await db().computeRegistrationToken.count({ where: { usedAt: { not: null } } })).toBe(1);
    });

    it("refuses the 21st enrollment of one Compute in a minute", async () => {
        const { compute } = await createGenerationTwoCompute("rate");
        const setupCode = await issueTestSetupCode(compute.id);
        await enroll(testServerIdentity().enrollRequest(setupCode));
        const intruder = testServerIdentity();
        const refusals: unknown[] = [];
        for (let attempt = 0; attempt < 20; attempt++) {
            refusals.push(
                await enroll(intruder.enrollRequest(setupCode)).catch((error: EnrollmentRefusedError) => error.status),
            );
        }
        expect(refusals).toEqual([...Array(19).fill(403), 429]);
    });

    describe("the mesh address", () => {
        it("gives the Compute a /24 at its first enrollment and each Server the lowest free host, the same on a retry", async () => {
            const { compute } = await createGenerationTwoCompute("mesh-address");
            const first = await enrollNew(compute.id, "first");
            const { meshCidr } = await db().compute.findUniqueOrThrow({ where: { id: compute.id } });
            const prefix = meshCidr?.replace(/\.0\/24$/, "");
            expect(first.answer.meshAddress).toBe(`${prefix}.1/24`);
            const second = await enrollNew(compute.id, "second");
            expect(second.answer.meshAddress).toBe(`${prefix}.2/24`);
            // A revoked Server keeps its address until its name is taken again, which deletes it.
            await serverEnrollmentService.revoke(first.answer.serverId);
            expect((await enrollNew(compute.id, "third")).answer.meshAddress).toBe(`${prefix}.3/24`);
            expect((await enrollNew(compute.id, "first")).answer.meshAddress).toBe(`${prefix}.1/24`);
            const retry = await enroll(second.request);
            expect(retry.meshAddress).toBe(`${prefix}.2/24`);
        });

        it("never takes a /24 another Compute holds", async () => {
            const { compute } = await createGenerationTwoCompute("mesh-collision");
            const other = await createGenerationTwoCompute("mesh-other");
            await db().compute.update({
                where: { id: other.compute.id },
                data: { meshCidr: MeshAddressUtils.cidrFor(compute.id, 0) },
            });
            await enrollNew(compute.id, "first");
            const { meshCidr } = await db().compute.findUniqueOrThrow({ where: { id: compute.id } });
            expect(meshCidr).toBe(MeshAddressUtils.cidrFor(compute.id, 1));
        });

        it("refuses a Server once all 254 addresses are taken", async () => {
            const { compute } = await createGenerationTwoCompute("mesh-full");
            await enrollNew(compute.id, "first");
            const { meshCidr } = await db().compute.findUniqueOrThrow({ where: { id: compute.id } });
            const prefix = meshCidr?.replace(/\.0\/24$/, "");
            await db().computeNode.createMany({
                data: Array.from({ length: 253 }, (_, index) => ({
                    computeId: compute.id,
                    generation: 2,
                    name: `filler-${index + 2}`,
                    identityPublicKey: `ed25519:filler-${index}`,
                    sealingPublicKey: `age1filler${index}`,
                    meshAddress: `${prefix}.${index + 2}/24`,
                })),
            });
            expect(await refusal(enrollNew(compute.id, "one-too-many"))).toBe(
                "This Compute's mesh has no address left: it holds 254 Servers.",
            );
        });
    });

    describe("the container subnet", () => {
        it("gives each Server the lowest free /23 of 10.42.0.0/16, the same on a retry", async () => {
            const { compute } = await createGenerationTwoCompute("container-subnet");
            const subnetOf = async (serverId: string) =>
                (await db().computeNode.findUniqueOrThrow({ where: { id: serverId } })).containerSubnet;
            const first = await enrollNew(compute.id, "first");
            const second = await enrollNew(compute.id, "second");
            expect(await subnetOf(first.answer.serverId)).toBe("10.42.0.0/23");
            expect(await subnetOf(second.answer.serverId)).toBe("10.42.2.0/23");
            await enroll(second.request);
            expect(await subnetOf(second.answer.serverId)).toBe("10.42.2.0/23");
            // A revoked Server keeps its subnet until its name is taken again, which deletes it.
            await serverEnrollmentService.revoke(first.answer.serverId);
            const third = await enrollNew(compute.id, "third");
            expect(await subnetOf(third.answer.serverId)).toBe("10.42.4.0/23");
            const again = await enrollNew(compute.id, "first");
            expect(await subnetOf(again.answer.serverId)).toBe("10.42.0.0/23");
        });

        it("refuses a Server once all 128 subnets are taken", async () => {
            const { compute } = await createGenerationTwoCompute("container-full");
            await enrollNew(compute.id, "first");
            await db().computeNode.createMany({
                data: Array.from({ length: 127 }, (_, index) => ({
                    computeId: compute.id,
                    generation: 2,
                    name: `filler-${index + 2}`,
                    identityPublicKey: `ed25519:filler-${index}`,
                    sealingPublicKey: `age1filler${index}`,
                    containerSubnet: `10.42.${2 * (index + 1)}.0/23`,
                })),
            });
            expect(await refusal(enrollNew(compute.id, "one-too-many"))).toBe(
                "This Compute's container network has no subnet left: it holds 128 Servers.",
            );
        });
    });

    it("keeps only an IPv4 address Cloudflare reported", async () => {
        const { compute } = await createGenerationTwoCompute("address");
        const answer = await serverEnrollmentService.enroll(
            testServerIdentity().enrollRequest(await issueTestSetupCode(compute.id)),
            { observedAddress: "2001:db8::1" },
        );
        const stored = await db().computeNode.findUniqueOrThrow({ where: { id: answer.serverId } });
        expect(stored.observedPublicIpv4).toBeNull();
    });

    describe("the database", () => {
        it("keeps generation 1 Servers without an identity, and every Server of its Compute's generation", async () => {
            const { compute: generationOne } = await createTestOrganizationAndCompute("constraints");
            const legacy = {
                computeId: generationOne.id,
                name: "legacy",
                privateIp: "10.0.0.5",
                networkInterface: "eth0",
                agentCredentialHash: "f".repeat(64),
            };
            await expect(
                db().computeNode.create({ data: { ...legacy, identityPublicKey: testServerIdentity().identityKey } }),
            ).rejects.toThrow();
            const { compute: generationTwo } = await createGenerationTwoCompute("constraints-2");
            await expect(
                db().computeNode.create({ data: { ...legacy, computeId: generationTwo.id } }),
            ).rejects.toThrow();
            await db().computeNode.create({ data: legacy });
            await expect(
                db().compute.update({ where: { id: generationOne.id }, data: { generation: 2 } }),
            ).rejects.toThrow();
        });
    });

    describe("signed requests", () => {
        async function enrolledServer() {
            const { compute } = await createGenerationTwoCompute("signed");
            const identity = testServerIdentity();
            const answer = await enroll(identity.enrollRequest(await issueTestSetupCode(compute.id)));
            return { identity, serverId: answer.serverId };
        }

        const refused = (promise: Promise<unknown>) =>
            promise.then(
                () => "accepted",
                (error: unknown) => (error instanceof AgentRequestRefusedError ? error.reason : error),
            );

        it("accepts a signed request once, and refuses its replay on another API instance", async () => {
            const { identity, serverId } = await enrolledServer();
            const { request, body } = identity.signedRequest(serverId, "/v1/progress?attempt=2", { body: "{}" });
            const secondInstance = new PrismaClient({ adapter: new PrismaPg({ connectionString: ctx.databaseUrl }) });
            try {
                await expect(agentRequestService.authenticate(request, body)).resolves.toMatchObject({ id: serverId });
                const nonce = AgentIdentityUtils.parseSignedRequest(request.headers.get("authorization"))?.nonce ?? "";
                const firstClient = ctx.getDataAccess().client;
                ctx.getDataAccess().client = secondInstance;
                try {
                    const again = identity.signedRequest(serverId, "/v1/progress?attempt=2", { body: "{}", nonce });
                    expect(await refused(agentRequestService.authenticate(again.request, again.body))).toBe("replayed");
                    const fresh = identity.signedRequest(serverId, "/v1/progress?attempt=2", { body: "{}" });
                    expect(await refused(agentRequestService.authenticate(fresh.request, fresh.body))).toBe("accepted");
                } finally {
                    ctx.getDataAccess().client = firstClient;
                }
            } finally {
                await secondInstance.$disconnect();
            }
        });

        it("records a nonce once when two API instances race for it, apart from a challenge of the same value", async () => {
            const { identity, serverId } = await enrolledServer();
            const nonce = "KioqKioqKioqKioqKioqKg";
            const secondInstance = new PrismaClient({ adapter: new PrismaPg({ connectionString: ctx.databaseUrl }) });
            try {
                const now = new Date();
                const results = await Promise.allSettled([
                    agentRequestService.recordOnce(serverId, "request", nonce, now),
                    secondInstance.agentRequestNonce.create({
                        data: { serverId, nonce: `request:${nonce}`, expiresAt: new Date(now.getTime() + 600_000) },
                    }),
                ]);
                expect(results.filter(({ status }) => status === "fulfilled")).toHaveLength(1);
                const again = identity.signedRequest(serverId, "/v1/installed", { nonce });
                expect(await refused(agentRequestService.authenticate(again.request, again.body))).toBe("replayed");
                await expect(
                    agentRequestService.recordOnce(serverId, "challenge", nonce, now),
                ).resolves.toBeUndefined();
            } finally {
                await secondInstance.$disconnect();
            }
        });

        it("refuses a request outside two minutes, by another key, host, target or body, sent to a rewritten target, or of an unknown Server", async () => {
            const { identity, serverId } = await enrolledServer();
            const now = new Date();
            const at = (seconds: number) => new Date(now.getTime() + seconds * 1000);
            const authenticate = ({ request, body }: { request: Request; body: Uint8Array }) =>
                refused(agentRequestService.authenticate(request, body, now));
            const sign = (options: Parameters<typeof identity.signedRequest>[2] = {}) =>
                identity.signedRequest(serverId, "/v1/installed", { at: now, body: '{"a":1}', ...options });

            const cases: [ReturnType<typeof sign>, string][] = [
                [sign({ at: at(-121) }), "clock"],
                [sign({ at: at(121) }), "clock"],
                [testServerIdentity().signedRequest(serverId, "/v1/installed", { at: now }), "signature"],
                [sign({ host: "agents.elsewhere.test" }), "signature"],
                [sign({ sentTarget: "/v1/progress" }), "signature"],
                [{ ...sign(), body: new TextEncoder().encode('{"a":2}') }, "signature"],
                [sign({ sentTarget: "/v1/x/../installed" }), "malformed"],
                [sign({ sentTarget: "/v1/installed?" }), "malformed"],
                [sign({ sentTarget: "/v1//installed" }), "malformed"],
                [identity.signedRequest(crypto.randomUUID(), "/v1/installed", { at: now }), "unknown"],
            ];
            for (const [request, reason] of cases) expect(await authenticate(request), reason).toBe(reason);
            const unrecorded = sign();
            unrecorded.request.headers.delete("x-fastploy-request-target");
            expect(await authenticate(unrecorded)).toBe("malformed");
            expect(await authenticate(sign({ at: at(119) }))).toBe("accepted");
            // Nothing was recorded for the refused requests: a signature is checked before any state changes.
            expect(await db().agentRequestNonce.count()).toBe(1);
        });

        it("refuses a target header that is not the request's own URL, and records each contact", async () => {
            const { identity, serverId } = await enrolledServer();
            const now = new Date("2026-11-25T10:00:00Z");
            const signed = identity.signedRequest(serverId, "/v1/installed", { at: now });
            // A server that does not record the target hands on the client's header: it must match the URL served.
            const elsewhere = new Request("https://app.test/api/agent/v1/progress", {
                method: "POST",
                headers: signed.request.headers,
                body: signed.body,
            });
            expect(await refused(agentRequestService.authenticate(elsewhere, signed.body, now))).toBe("malformed");

            await agentRequestService.authenticate(signed.request, signed.body, now);
            expect((await db().computeNode.findUniqueOrThrow({ where: { id: serverId } })).lastSeenAt).toEqual(now);
        });

        it("refuses every signed request of a revoked Server at once, and keeps when it was revoked", async () => {
            const { identity, serverId } = await enrolledServer();
            const before = identity.signedRequest(serverId, "/v1/progress");
            await expect(agentRequestService.authenticate(before.request, before.body)).resolves.toBeDefined();
            const revokedAt = new Date("2026-11-25T10:00:00Z");

            await serverEnrollmentService.revoke(serverId, revokedAt);
            await serverEnrollmentService.revoke(serverId, new Date());

            const { request, body } = identity.signedRequest(serverId, "/v1/progress");
            expect(await refused(agentRequestService.authenticate(request, body))).toBe("revoked");
            expect((await db().computeNode.findUniqueOrThrow({ where: { id: serverId } })).revokedAt).toEqual(
                revokedAt,
            );
        });

        it("deletes only expired nonces", async () => {
            const { serverId } = await enrolledServer();
            const now = new Date();
            await agentRequestService.recordOnce(serverId, "request", "old", new Date(now.getTime() - 11 * 60_000));
            await agentRequestService.recordOnce(serverId, "request", "new", now);

            expect(await agentRequestService.sweepExpired(now)).toBe(1);
            expect((await db().agentRequestNonce.findMany()).map(({ nonce }) => nonce)).toEqual(["request:new"]);
        });
    });
});

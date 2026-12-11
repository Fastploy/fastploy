import { createHash, createHmac, generateKeyPairSync, randomBytes, sign } from "node:crypto";
import { protocolV1Fixture } from "@/__tests__/agent-protocol.utils";
import { createTestOrganizationAndCompute } from "@/__tests__/prisma-test.utils";
import dataAccess from "@/server/adapters/db.client";
import { AgeRecipientUtils } from "@/server/compute/age-recipient.utils";
import { AgentIdentityUtils } from "@/server/compute/agent-identity.utils";
import { agentsHost } from "@/server/compute/agent-request.service";
import agentSessionService from "@/server/compute/agent-session.service";
import { ComputeRegistrationTokenUtils } from "@/server/compute/compute-registration-token.utils";
import { gatewayKey } from "@/server/compute/gateway-key.utils";
import serverEnrollmentService from "@/server/compute/server-enrollment.service";
import { REQUEST_TARGET_HEADER } from "@/server/utils/http-headers.utils";
import type { AgentEnrollRequest } from "@/shared/agent-protocol/v1/enroll";
import { openSealed } from "./age-open-test.utils";

export type TestServerIdentity = ReturnType<typeof testServerIdentity>;

/**
 * A Server's identity as the Go Agent makes one: an Ed25519 identity key that signs, and a sealing key in the age
 * recipient format.
 */
export function testServerIdentity() {
    const { privateKey, publicKey } = generateKeyPairSync("ed25519");
    const x = publicKey.export({ format: "jwk" }).x ?? "";
    const identityKey = `ed25519:${x}`;
    const sealingPair = generateKeyPairSync("x25519");
    const sealing = Buffer.from(sealingPair.publicKey.export({ format: "jwk" }).x ?? "", "base64url");
    const sealingKey = AgeRecipientUtils.encode(sealing);
    const signWith = (message: string) => sign(null, Buffer.from(message), privateKey).toString("base64url");

    return {
        identityKey,
        sealingKey,
        sign: signWith,
        /** Opens what the control plane sealed to this Server, as `identity.Open` does in the Agent. */
        open: (sealed: Buffer) => openSealed(sealed, sealingPair.privateKey, sealing),

        /** An enrollment request as `fastploy-agent install` sends it, with `facts` from the fixture unless given. */
        enrollRequest(setupCode: string, overrides: Partial<AgentEnrollRequest> = {}): AgentEnrollRequest {
            return {
                setupCode,
                identityKey,
                sealingKey,
                sealingKeySignature: signWith(AgentIdentityUtils.sealingKeyMessage(identityKey, sealingKey)),
                facts: protocolV1Fixture<AgentEnrollRequest>("enroll.request.json").facts,
                proof: signWith(AgentIdentityUtils.enrollmentMessage(setupCode, identityKey, sealingKey)),
                ...overrides,
            };
        },

        /**
         * A signed request for `target` under agents.<platform domain>, as the API receives it under its mount: the
         * custom server records the target as sent. `sentTarget` sends it to another target than the one signed, and
         * `host` signs it for another agents host.
         */
        signedRequest(
            serverId: string,
            target: string,
            options: {
                method?: string;
                body?: string;
                at?: Date;
                nonce?: string;
                sentTarget?: string;
                host?: string;
            } = {},
        ) {
            const method = options.method ?? "POST";
            const body = new Uint8Array(Buffer.from(options.body ?? ""));
            const timestamp = Math.floor((options.at ?? new Date()).getTime() / 1000);
            const nonce = options.nonce ?? randomBytes(16).toString("base64url");
            const host = options.host ?? agentsHost();
            const message = AgentIdentityUtils.requestMessage(
                { host, serverId, method, target, body },
                timestamp,
                nonce,
            );
            const sent = `/api/agent${options.sentTarget ?? target}`;
            return {
                request: new Request(`https://app.test${sent}`, {
                    method,
                    headers: {
                        authorization: `Fastploy-Agent server=${serverId},ts=${timestamp},nonce=${nonce},sig=${signWith(message)}`,
                        [REQUEST_TARGET_HEADER]: sent,
                    },
                    body: method === "GET" ? undefined : body,
                }),
                body,
            };
        },
    };
}

/** A session challenge as the gateway makes one with `gatewayKey`, valid for 60 seconds from `issuedAt`. */
export function testChallenge(gatewayKey: string, issuedAt = new Date(), random = randomBytes(16)) {
    const head = Buffer.alloc(24);
    head.writeBigUInt64BE(BigInt(Math.floor(issuedAt.getTime() / 1000) + 60));
    random.copy(head, 8);
    const mac = createHmac("sha256", gatewayKey).update("fastploy-challenge-v1").update(head).digest();
    return Buffer.concat([head, mac]).toString("base64url");
}

/** The hello of `hello.json` for an enrolled Server, with its ID and keys, encoded as the Agent sends it. */
export function testHello(serverId: string, identity: { identityKey: string; sealingKey: string }, changes = {}) {
    const hello = protocolV1Fixture<{ facts: { mesh: object } }>("hello.json");
    const server = { id: serverId, identityKey: identity.identityKey, sealingKey: identity.sealingKey };
    // Each Server's own WireGuard key, as no two Servers share one.
    const facts = { ...hello.facts, mesh: { ...hello.facts.mesh, publicKey: testWireGuardKey(serverId) } };
    return Buffer.from(JSON.stringify({ ...hello, server, facts, ...changes })).toString("base64url");
}

export function testWireGuardKey(serverId: string) {
    return createHash("sha256").update(serverId).digest("base64");
}

/** A setup code for a generation 2 Server of `computeId`, valid for an hour unless told otherwise. */
export async function issueTestSetupCode(
    computeId: string,
    expiresAt = new Date(Date.now() + 3_600_000),
    serverRoles = ["general", "ingress"],
) {
    const setupCode = ComputeRegistrationTokenUtils.generate();
    await dataAccess.client.computeRegistrationToken.create({
        data: { computeId, serverRoles, tokenHash: ComputeRegistrationTokenUtils.hash(setupCode), expiresAt },
    });
    return setupCode;
}

export async function createGenerationTwoCompute(label: string) {
    const { organization, compute } = await createTestOrganizationAndCompute(label);
    await dataAccess.client.compute.update({ where: { id: compute.id }, data: { generation: 2 } });
    return { organization, compute };
}

/** A Server of `computeId` named `hostname`, enrolled with a new identity as `fastploy-agent install` does, and active. */
export async function enrollTestServer(computeId: string, hostname: string) {
    const identity = testServerIdentity();
    const request = identity.enrollRequest(await issueTestSetupCode(computeId));
    const { serverId } = await serverEnrollmentService.enroll(
        { ...request, facts: { ...request.facts, hostname } },
        { observedAddress: null },
    );
    await dataAccess.client.computeNode.update({ where: { id: serverId }, data: { status: "ACTIVE" } });
    return { serverId, identity };
}

/**
 * Opens a session for an enrolled Server on the gateway at `gatewayUrl`, as a gateway does once it checked the
 * challenge: the hello of `hello.json` naming `capabilities`, with `helloChanges`, signed with the Server's key. Needs
 * FP_AGENT_GATEWAY_KEY.
 */
export async function openTestSession(
    serverId: string,
    identity: TestServerIdentity,
    gatewayUrl: string,
    capabilities: readonly string[],
    helloChanges: object = {},
) {
    const key = gatewayKey();
    if (!key) throw new Error("Set FP_AGENT_GATEWAY_KEY to open a session.");
    const challenge = testChallenge(key);
    const hello = testHello(serverId, identity, { capabilities, ...helloChanges });
    const sessionId = crypto.randomUUID();
    await agentSessionService.open({
        sessionId,
        gateway: crypto.randomUUID(),
        gatewayUrl,
        serverId,
        challenge,
        hello,
        signature: identity.sign(
            AgentIdentityUtils.sessionMessage(challenge, serverId, Buffer.from(hello, "base64url")),
        ),
        address: null,
    });
    return sessionId;
}

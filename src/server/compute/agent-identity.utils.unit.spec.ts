import { testServerIdentity } from "@/__tests__/agent-identity-test.utils";
import { protocolV1Fixture } from "@/__tests__/agent-protocol.utils";
import type { AgentEnrollRequest } from "@/shared/agent-protocol/v1/enroll";
import { AgentIdentityUtils } from "./agent-identity.utils";

type Vectors = {
    identity: { identityKey: string; sealingKey: string };
    enrollment: { setupCode: string; message: string; proof: string };
    sealingKey: { message: string; signature: string };
    request: {
        host: string;
        serverId: string;
        method: string;
        pathQuery: string;
        timestamp: number;
        nonce: string;
        body: string;
        message: string;
        authorization: string;
    };
    session: { challenge: string; serverId: string; hello: string; message: string; signature: string };
    targets: { accepted: string[]; refused: string[] };
    headers: { accepted: string[]; refused: string[] };
    weakKeys: string[];
};
const vectors = protocolV1Fixture<Vectors>("vectors/signatures.json");
const { identityKey, sealingKey } = vectors.identity;
const bytes = (text: string) => new TextEncoder().encode(text);

describe("AgentIdentityUtils", () => {
    it("builds the messages the Go Agent signs", () => {
        const { request, session } = vectors;
        expect(AgentIdentityUtils.enrollmentMessage(vectors.enrollment.setupCode, identityKey, sealingKey)).toBe(
            vectors.enrollment.message,
        );
        expect(AgentIdentityUtils.sealingKeyMessage(identityKey, sealingKey)).toBe(vectors.sealingKey.message);
        expect(
            AgentIdentityUtils.requestMessage(
                {
                    host: request.host,
                    serverId: request.serverId,
                    method: request.method,
                    target: request.pathQuery,
                    body: bytes(request.body),
                },
                request.timestamp,
                request.nonce,
            ),
        ).toBe(request.message);
        expect(AgentIdentityUtils.sessionMessage(session.challenge, session.serverId, bytes(session.hello))).toBe(
            session.message,
        );
    });

    it("verifies the Go Agent's signatures", () => {
        const signed = AgentIdentityUtils.parseSignedRequest(vectors.request.authorization);
        expect(signed).toEqual({
            serverId: vectors.request.serverId,
            timestamp: vectors.request.timestamp,
            nonce: vectors.request.nonce,
            signature: expect.any(String),
        });
        for (const [message, signature] of [
            [vectors.enrollment.message, vectors.enrollment.proof],
            [vectors.sealingKey.message, vectors.sealingKey.signature],
            [vectors.request.message, signed?.signature ?? ""],
            [vectors.session.message, vectors.session.signature],
        ] as const) {
            expect(AgentIdentityUtils.verify(identityKey, message, signature)).toBe(true);
        }
    });

    it("verifies the proof of protocol 1's enrollment fixture", () => {
        const request = protocolV1Fixture<AgentEnrollRequest>("enroll.request.json");
        const message = AgentIdentityUtils.enrollmentMessage(
            request.setupCode,
            request.identityKey,
            request.sealingKey,
        );
        expect(AgentIdentityUtils.verify(request.identityKey, message, request.proof)).toBe(true);
    });

    it("refuses a signature by another key, of another message, or of another purpose", () => {
        const other = testServerIdentity();
        const { message, proof } = vectors.enrollment;
        expect(AgentIdentityUtils.verify(identityKey, message, other.sign(message))).toBe(false);
        expect(AgentIdentityUtils.verify(other.identityKey, message, proof)).toBe(false);
        expect(
            AgentIdentityUtils.verify(
                identityKey,
                AgentIdentityUtils.enrollmentMessage("FP-AAAA-BBBB-CCCC-DDDD", identityKey, sealingKey),
                proof,
            ),
        ).toBe(false);
        expect(AgentIdentityUtils.verify(identityKey, vectors.sealingKey.message, proof)).toBe(false);
    });

    it("accepts and refuses the same request targets as the Go Agent", () => {
        for (const target of vectors.targets.accepted)
            expect(AgentIdentityUtils.isCanonicalTarget(target), target).toBe(true);
        for (const target of vectors.targets.refused)
            expect(AgentIdentityUtils.isCanonicalTarget(target), target).toBe(false);
    });

    it("reads only the exact signed request header the Go Agent reads", () => {
        for (const header of vectors.headers.accepted) {
            expect(AgentIdentityUtils.parseSignedRequest(header), header).toBeDefined();
        }
        for (const header of vectors.headers.refused) {
            expect(AgentIdentityUtils.parseSignedRequest(header), header).toBeUndefined();
        }
    });

    it("refuses a small-order or non-canonical identity key, whatever it signed", () => {
        expect(vectors.weakKeys.length).toBeGreaterThan(0);
        for (const key of vectors.weakKeys) {
            expect(AgentIdentityUtils.verify(key, vectors.enrollment.message, vectors.enrollment.proof), key).toBe(
                false,
            );
        }
    });

    it("refuses a malformed or differently spelled key and a malformed signature", () => {
        const { message, proof } = vectors.enrollment;
        const encoded = identityKey.slice("ed25519:".length);
        // The last character carries 2 unused bits: flipping one spells the same key another way.
        const respelled = `ed25519:${encoded.slice(0, -1)}${encoded.at(-1) === "w" ? "x" : "w"}`;
        for (const key of ["", "ed25519:", `x25519:${encoded}`, `${identityKey}A`, respelled]) {
            expect(AgentIdentityUtils.verify(key, message, proof), key).toBe(false);
        }
        // The last character of a signature carries 4 unused bits: flipping one spells the same bytes another way.
        const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
        const respelledProof = `${proof.slice(0, -1)}${alphabet[alphabet.indexOf(proof.at(-1) ?? "A") ^ 1]}`;
        expect(Buffer.from(respelledProof, "base64url")).toEqual(Buffer.from(proof, "base64url"));
        for (const signature of ["", proof.slice(0, 85), `${proof}==`, proof.replace(/^./, "+"), respelledProof]) {
            expect(AgentIdentityUtils.verify(identityKey, message, signature), signature).toBe(false);
        }
    });

    it("reads only a well-formed signed request header", () => {
        const { authorization } = vectors.request;
        for (const header of [
            null,
            "",
            authorization.replace("Fastploy-Agent", "Bearer"),
            authorization.replace(",ts=", ",time="),
            `${authorization},extra=1`,
            authorization.replace(/nonce=[^,]+/, "nonce=short"),
        ]) {
            expect(AgentIdentityUtils.parseSignedRequest(header), String(header)).toBeUndefined();
        }
    });

    it("fingerprints a recovery recipient as the installer prints it", () => {
        expect(AgentIdentityUtils.recipientFingerprint(sealingKey)).toMatch(/^[a-f0-9]{32}$/);
        expect(AgentIdentityUtils.recipientFingerprint(sealingKey)).not.toBe(
            AgentIdentityUtils.recipientFingerprint(testServerIdentity().sealingKey),
        );
    });
});

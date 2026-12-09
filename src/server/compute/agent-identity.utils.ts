import { createHash, createPublicKey, type KeyObject, verify } from "node:crypto";

/**
 * Each message starts with its own first line, so a signature of one is never taken for another.
 * agent/protocol/v1/testdata/vectors/signatures.json holds the Agent and this file to the same bytes.
 */
const IDENTITY_PREFIX = "ed25519:";
const BASE64URL_32 = /^[A-Za-z0-9_-]{43}$/;
const BASE64URL_64 = /^[A-Za-z0-9_-]{86}$/;
/** The one form of the header: one space, these parameters in this order, ts in decimal without leading zeros. */
const SIGNED_REQUEST =
    /^Fastploy-Agent server=([0-9a-f-]{36}),ts=(0|[1-9]\d{0,11}),nonce=([A-Za-z0-9_-]{22}),sig=([A-Za-z0-9_-]{86})$/;
/** Percent-encoding is refused rather than accepted in one of its spellings, so a target has one spelling. */
const SEGMENT = /^[A-Za-z0-9\-._~!$&'()*+,;=:@]+$/;
const QUERY = /^[A-Za-z0-9\-._~!$&'()*+,;=:@/?]+$/;

/**
 * Any signature verifies against a small-order key; p - 1, p and p + 1 are among them in their non-canonical spelling.
 */
const SMALL_ORDER = [
    "0000000000000000000000000000000000000000000000000000000000000000",
    "0100000000000000000000000000000000000000000000000000000000000000",
    "26e8958fc2b227b045c3f489f2ef98f0d5dfac05d3c63339b13802886d53fc05",
    "c7176a703d4dd84fba3c0b760d10670f2a2053fa2c39ccc64ec7fd7792ac037a",
    "ecffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff7f",
    "edffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff7f",
    "eeffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff7f",
];
/** A y coordinate of p = 2^255 - 19 or more spells a point a second way. */
const NON_CANONICAL_Y = /^(e[d-f]|f[0-9a-f])f{60}7f$/;

const sha256Hex = (data: string | Uint8Array) => createHash("sha256").update(data).digest("hex");
const canonicalBase64Url = (text: string) => Buffer.from(text, "base64url").toString("base64url") === text;

type SignedRequestHeader = { serverId: string; timestamp: number; nonce: string; signature: string };
type SignedRequest = { host: string; serverId: string; method: string; target: string; body: Uint8Array };

export const AgentIdentityUtils = {
    enrollmentMessage: (setupCode: string, identityKey: string, sealingKey: string) =>
        `fastploy-enroll-v1\n${sha256Hex(setupCode)}\n${identityKey}\n${sealingKey}`,

    sealingKeyMessage: (identityKey: string, sealingKey: string) =>
        `fastploy-sealing-key-v1\n${identityKey}\n${sealingKey}`,

    requestMessage: ({ host, serverId, method, target, body }: SignedRequest, timestamp: number, nonce: string) =>
        `fastploy-agent-request-v1\n${host}\n${serverId}\n${method}\n${target}\n${timestamp}\n${nonce}\n${sha256Hex(body)}`,

    sessionMessage: (challenge: string, serverId: string, hello: Uint8Array) =>
        `fastploy-session-v1\n${challenge}\n${serverId}\n${sha256Hex(hello)}`,

    /**
     * The Agent signs only a target no URL parser rewrites, and a request is verified over the target it was sent to,
     * exactly.
     */
    isCanonicalTarget(target: string): boolean {
        const [path = "", ...rest] = target.split("?");
        const query = rest.join("?");
        if (!path.startsWith("/") || (rest.length > 0 && !QUERY.test(query))) return false;
        return path
            .slice(1)
            .split("/")
            .every((segment) => SEGMENT.test(segment) && segment !== "." && segment !== "..");
    },

    /** Verifying needs no secret, so its timing tells a caller nothing it could not compute itself. */
    verify(identityKey: string, message: string, signature: string): boolean {
        const key = publicKey(identityKey);
        if (!key || !BASE64URL_64.test(signature) || !canonicalBase64Url(signature)) return false;
        return verify(null, Buffer.from(message, "utf8"), key, Buffer.from(signature, "base64url"));
    },

    parseSignedRequest(authorization: string | null): SignedRequestHeader | undefined {
        const match = SIGNED_REQUEST.exec(authorization ?? "");
        if (!match) return undefined;
        const [, serverId = "", timestamp = "", nonce = "", signature = ""] = match;
        return { serverId, timestamp: Number(timestamp), nonce, signature };
    },

    /** 128 bits, as the installer prints it. */
    recipientFingerprint: (recipient: string) => sha256Hex(recipient).slice(0, 32),
};

function publicKey(identityKey: string): KeyObject | undefined {
    if (!identityKey.startsWith(IDENTITY_PREFIX)) return undefined;
    const x = identityKey.slice(IDENTITY_PREFIX.length);
    // One spelling per key: a 43rd character with stray low bits would decode to the same key.
    if (!BASE64URL_32.test(x) || !canonicalBase64Url(x)) return undefined;
    const bytes = Buffer.from(x, "base64url");
    bytes[31] = (bytes[31] ?? 0) & 0x7f;
    const y = bytes.toString("hex");
    if (SMALL_ORDER.includes(y) || NON_CANONICAL_Y.test(y)) return undefined;
    try {
        return createPublicKey({ key: { kty: "OKP", crv: "Ed25519", x }, format: "jwk" });
    } catch {
        return undefined;
    }
}

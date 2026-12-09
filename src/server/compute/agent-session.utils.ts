import { createHmac, timingSafeEqual } from "node:crypto";
import { AGENT_PROTOCOL } from "@/shared/agent-protocol/v1/hello";

/**
 * base64url of expiry (8 bytes, big-endian unix seconds) ‖ random (16 bytes) ‖ HMAC-SHA256 with the gateway key over
 * `fastploy-challenge-v1` ‖ expiry ‖ random, valid 60 seconds. The API checks it again, so a session never rests on one
 * gateway's check alone.
 */
const CHALLENGE = /^[A-Za-z0-9_-]{75}$/;
const CHALLENGE_LABEL = "fastploy-challenge-v1";
const CHALLENGE_LIFETIME_SECONDS = 60;
/** The gateway's clock may differ from the API's by as much as a signed request's may. */
const CLOCK_SKEW_SECONDS = 120;
/** The hello is at most 16 KiB, sent as unpadded base64url. */
const MAX_HELLO_BYTES = 16 * 1024;
const BASE64URL = /^[A-Za-z0-9_-]+$/;

export const AgentSessionUtils = {
    /** Undefined for any invalid string, so a caller learns nothing about why. */
    challengeRandom(gatewayKey: string, challenge: string, now: Date): string | undefined {
        if (!CHALLENGE.test(challenge)) return undefined;
        const raw = Buffer.from(challenge, "base64url");
        // One spelling per challenge: the last character's spare bits must be zero.
        if (raw.length !== 56 || raw.toString("base64url") !== challenge) return undefined;
        const head = raw.subarray(0, 24);
        const mac = createHmac("sha256", gatewayKey).update(CHALLENGE_LABEL).update(head).digest();
        if (!timingSafeEqual(mac, raw.subarray(24))) return undefined;
        const expiry = Number(raw.readBigUInt64BE(0));
        const seconds = now.getTime() / 1000;
        const valid =
            expiry >= seconds - CLOCK_SKEW_SECONDS &&
            expiry <= seconds + CHALLENGE_LIFETIME_SECONDS + CLOCK_SKEW_SECONDS;
        return valid ? head.subarray(8).toString("base64url") : undefined;
    },

    helloBytes(encoded: string): Uint8Array | undefined {
        if (!BASE64URL.test(encoded)) return undefined;
        const bytes = Buffer.from(encoded, "base64url");
        if (bytes.length === 0 || bytes.length > MAX_HELLO_BYTES || bytes.toString("base64url") !== encoded) {
            return undefined;
        }
        return new Uint8Array(bytes);
    },

    agreedProtocol({ protocol, minProtocol }: { protocol: number; minProtocol: number }): number | undefined {
        const highest = Math.min(protocol, AGENT_PROTOCOL.max);
        return highest >= Math.max(minProtocol, AGENT_PROTOCOL.min) ? highest : undefined;
    },
};

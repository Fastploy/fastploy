import { readFileSync } from "node:fs";
import path from "node:path";
import { testChallenge } from "@/__tests__/agent-identity-test.utils";
import { AgentSessionUtils } from "./agent-session.utils";

type ChallengeVector = { gatewayKey: string; expiry: number; random: string; challenge: string };
const vector: ChallengeVector = JSON.parse(
    readFileSync(path.join(process.cwd(), "agent/protocol/v1/testdata/vectors/signatures.json"), "utf8"),
).challenge;
const issuedAt = new Date((vector.expiry - 60) * 1000);

const challengeWith = (key: string, expiry: number) =>
    testChallenge(key, new Date((expiry - 60) * 1000), Buffer.alloc(16, 0x2a));

describe("AgentSessionUtils.challengeRandom", () => {
    it("reads the shared vector's random part, as the gateway made it", () => {
        expect(challengeWith(vector.gatewayKey, vector.expiry)).toBe(vector.challenge);
        expect(AgentSessionUtils.challengeRandom(vector.gatewayKey, vector.challenge, issuedAt)).toBe(vector.random);
    });

    it("accepts a challenge until its expiry, with the gateway's clock up to two minutes off either way", () => {
        const at = (seconds: number) => new Date((vector.expiry + seconds) * 1000);
        expect(AgentSessionUtils.challengeRandom(vector.gatewayKey, vector.challenge, at(120))).toBe(vector.random);
        expect(AgentSessionUtils.challengeRandom(vector.gatewayKey, vector.challenge, at(121))).toBeUndefined();
        expect(AgentSessionUtils.challengeRandom(vector.gatewayKey, vector.challenge, at(-180))).toBe(vector.random);
        expect(AgentSessionUtils.challengeRandom(vector.gatewayKey, vector.challenge, at(-181))).toBeUndefined();
    });

    it("refuses a forged challenge, whatever was changed", () => {
        const raw = Buffer.from(vector.challenge, "base64url");
        const flip = (index: number) => {
            const forged = Buffer.from(raw);
            forged[index] = (forged[index] ?? 0) ^ 1;
            return forged.toString("base64url");
        };
        const lastCharacter = vector.challenge.at(-1) ?? "";
        for (const forged of [
            challengeWith("another-gateway-key-0123456789abcdef", vector.expiry),
            flip(3),
            flip(12),
            flip(55),
            raw.subarray(0, 55).toString("base64url"),
            `${vector.challenge}=`,
            vector.challenge.replaceAll("-", "+").replaceAll("_", "/"),
            // The last character's spare bits spell the same bytes a second way.
            vector.challenge.slice(0, -1) + String.fromCharCode(lastCharacter.charCodeAt(0) + 1),
            "",
        ]) {
            expect(AgentSessionUtils.challengeRandom(vector.gatewayKey, forged, issuedAt)).toBeUndefined();
        }
    });
});

describe("AgentSessionUtils.helloBytes", () => {
    it("decodes canonical unpadded base64url of at most 16 KiB", () => {
        const hello = Buffer.from('{"protocol":1}');
        expect(AgentSessionUtils.helloBytes(hello.toString("base64url"))).toEqual(new Uint8Array(hello));
        expect(AgentSessionUtils.helloBytes(Buffer.alloc(16 * 1024, 1).toString("base64url"))?.length).toBe(16 * 1024);
    });

    it("refuses padding, standard base64, a second spelling, an empty hello and one over 16 KiB", () => {
        for (const encoded of [
            "eyJwcm90b2NvbCI6MX0=",
            "a+b/",
            "eyJwcm90b2NvbCI6MX1",
            "",
            Buffer.alloc(16 * 1024 + 1, 1).toString("base64url"),
        ]) {
            expect(AgentSessionUtils.helloBytes(encoded)).toBeUndefined();
        }
    });
});

describe("AgentSessionUtils.agreedProtocol", () => {
    it("is the highest protocol both sides speak, or nothing when the ranges miss", () => {
        expect(AgentSessionUtils.agreedProtocol({ protocol: 1, minProtocol: 1 })).toBe(1);
        expect(AgentSessionUtils.agreedProtocol({ protocol: 3, minProtocol: 1 })).toBe(1);
        expect(AgentSessionUtils.agreedProtocol({ protocol: 3, minProtocol: 2 })).toBeUndefined();
    });
});

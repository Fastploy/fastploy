import { AgentCredentialUtils } from "./agent-credential.utils";

describe("AgentCredentialUtils", () => {
    const computeId = "018f47f8-f364-7b91-bc49-26f63b5ca67d";
    const secret = "a".repeat(64);

    it("parses only a Compute-bound 256-bit credential", () => {
        expect(AgentCredentialUtils.parse(`${computeId}.${secret}`)).toEqual({ computeId, secret });
        for (const value of [
            secret,
            `not-a-uuid.${secret}`,
            `${computeId}.${"a".repeat(63)}`,
            `${computeId}.${"z".repeat(64)}`,
            `${computeId}.${secret}.extra`,
        ]) {
            expect(AgentCredentialUtils.parse(value)).toBeUndefined();
        }
    });

    it("stores a one-way hash and compares it in constant-time form", () => {
        const hash = AgentCredentialUtils.hash(secret);
        expect(hash).toMatch(/^[a-f0-9]{64}$/);
        expect(hash).not.toContain(secret);
        expect(AgentCredentialUtils.matches(secret, hash)).toBe(true);
        expect(AgentCredentialUtils.matches("b".repeat(64), hash)).toBe(false);
    });
});

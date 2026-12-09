import crypto from "node:crypto";

export const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

export function createCredentialHasher(prefix: string) {
    return {
        hash(secret: string): string {
            return crypto.createHash("sha256").update(prefix).update(secret).digest("hex");
        },
        matches(secret: string, expectedHash: string): boolean {
            const actual = Buffer.from(this.hash(secret), "hex");
            const expected = Buffer.from(expectedHash, "hex");
            return actual.length === expected.length && crypto.timingSafeEqual(actual, expected);
        },
    };
}

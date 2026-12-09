import crypto from "node:crypto";

const PREFIX = "compute-registration:";
const ALPHABET = "23456789ABCDEFGHJKLMNPQRSTUVWXYZ";
const CODE_PATTERN = /^FP-(?:[2-9A-HJ-NP-Z]{4}-){3}[2-9A-HJ-NP-Z]{4}$/;

function normalize(rawToken: string): string {
    const normalizedInput = rawToken.trim().toUpperCase();
    const withoutPrefix = /^FP[-\s]/.test(normalizedInput) ? normalizedInput.slice(3) : normalizedInput;
    const compact = withoutPrefix.replaceAll(/[^2-9A-Z]/g, "");
    if (compact.length !== 16) throw new Error("Setup code is invalid.");
    const grouped = compact.match(/.{4}/g)?.join("-");
    const normalized = `FP-${grouped ?? ""}`;
    if (!CODE_PATTERN.test(normalized)) throw new Error("Setup code is invalid.");
    return normalized;
}

export const ComputeRegistrationTokenUtils = {
    generate(): string {
        const random = crypto.randomBytes(16);
        let value = "";
        for (let index = 0; index < 16; index += 1) value += ALPHABET[random[index] & 31];
        return normalize(value);
    },

    hash(rawToken: string): string {
        const secret = process.env.BETTER_AUTH_SECRET;
        if (!secret) throw new Error("BETTER_AUTH_SECRET environment variable is not set.");
        return crypto
            .createHmac("sha256", secret)
            .update(`${PREFIX}${normalize(rawToken)}`)
            .digest("hex");
    },

    normalize,
};

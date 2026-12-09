import { CIPHERTEXT_PATTERN, CryptoUtils } from "./crypto.utils";

describe("CryptoUtils", () => {
    beforeEach(() => {
        process.env.FP_ENCRYPTION_KEY = "unit-test-encryption-key";
    });

    it("round-trips versioned ciphertext without storing plaintext", () => {
        const plaintext = "sensitive-value";
        const ciphertext = CryptoUtils.encrypt(plaintext);

        expect(ciphertext).toMatch(/^v1:/);
        expect(ciphertext).not.toContain(plaintext);
        expect(CryptoUtils.decrypt(ciphertext)).toBe(plaintext);
    });

    it("rejects ciphertext from an unsupported format", () => {
        expect(() => CryptoUtils.decrypt("invalid:ciphertext:value")).toThrow("Invalid ciphertext format.");
    });

    it("round-trips an authenticated empty value", () => {
        expect(CryptoUtils.decrypt(CryptoUtils.encrypt(""))).toBe("");
    });

    it("rejects truncated or extended ciphertext", () => {
        const encrypted = CryptoUtils.encrypt("");
        expect(() => CryptoUtils.decrypt(encrypted.slice(0, -1))).toThrow("Invalid ciphertext format.");
        expect(() => CryptoUtils.decrypt(`${encrypted}:extra`)).toThrow("Invalid ciphertext format.");
    });

    it("authenticates empty values and rejects shortened authentication tags", () => {
        const parts = CryptoUtils.encrypt("").split(":");
        const tag = Buffer.from(parts[2], "base64");
        tag[0] ^= 1;
        parts[2] = tag.toString("base64");
        expect(() => CryptoUtils.decrypt(parts.join(":"))).toThrow();
        parts[2] = tag.subarray(0, 8).toString("base64");
        expect(() => CryptoUtils.decrypt(parts.join(":"))).toThrow("Invalid ciphertext format.");
    });

    it("requires the dedicated encryption key", () => {
        delete process.env.FP_ENCRYPTION_KEY;
        expect(() => CryptoUtils.encrypt("value")).toThrow("FP_ENCRYPTION_KEY environment variable is not set.");
    });

    it("matches what it writes with the pattern that finds stored ciphertext", () => {
        const pattern = new RegExp(CIPHERTEXT_PATTERN);
        expect(CryptoUtils.encrypt("sensitive-value")).toMatch(pattern);
        expect(CryptoUtils.encrypt("")).toMatch(pattern);
        expect('[{"name":"Authorization","value":"v1:token"}]').not.toMatch(pattern);
    });
});

describe("encryption key rotation", () => {
    afterEach(() => vi.unstubAllEnvs());

    const rotate = () => {
        vi.stubEnv("FP_ENCRYPTION_KEY", "old-key");
        const old = CryptoUtils.encrypt("sensitive-value");
        vi.stubEnv("FP_ENCRYPTION_KEY", "new-key");
        vi.stubEnv("FP_ENCRYPTION_KEY_PREVIOUS", "old-key");
        return old;
    };

    it("decrypts values of the previous key while it is set, and writes only with the current one", () => {
        const old = rotate();
        expect(CryptoUtils.decrypt(old)).toBe("sensitive-value");
        const current = CryptoUtils.encrypt("other-value");
        vi.stubEnv("FP_ENCRYPTION_KEY_PREVIOUS", "");
        expect(CryptoUtils.decrypt(current)).toBe("other-value");
        expect(() => CryptoUtils.decrypt(old)).toThrow();
    });

    it("fails for a value neither key wrote", () => {
        vi.stubEnv("FP_ENCRYPTION_KEY", "another-key");
        const foreign = CryptoUtils.encrypt("value");
        rotate();
        expect(() => CryptoUtils.decrypt(foreign)).toThrow();
        expect(() => CryptoUtils.reencrypt(foreign)).toThrow();
    });

    it("re-encrypts a value of the previous key, and leaves one of the current key alone", () => {
        const old = rotate();
        const rewritten = CryptoUtils.reencrypt(old);
        expect(rewritten).toMatch(/^v1:/);
        expect(CryptoUtils.reencrypt(rewritten ?? "")).toBeUndefined();
        vi.stubEnv("FP_ENCRYPTION_KEY_PREVIOUS", "");
        expect(CryptoUtils.decrypt(rewritten ?? "")).toBe("sensitive-value");
        expect(() => CryptoUtils.reencrypt(old)).toThrow("The current encryption key cannot read this value.");
        expect(() => CryptoUtils.reencrypt("not:ciphertext")).toThrow("Invalid ciphertext format.");
    });
});

describe("strong passwords", () => {
    it.each([10, 25, 35, 52, 72])("generates %i characters with every required category", (length) => {
        const password = CryptoUtils.generateStrongPassword(length);
        expect(password).toHaveLength(length);
        expect(password).toMatch(/[A-Z]/);
        expect(password).toMatch(/[a-z]/);
        expect(password).toMatch(/[0-9]/);
        expect(password).toMatch(/[!$%*()_+[\]{},.-]/);
    });

    it.each([0, 9, 73, 10.5, Number.NaN, Number.POSITIVE_INFINITY])("rejects invalid length %s", (length) => {
        expect(() => CryptoUtils.generateStrongPassword(length)).toThrow("Password must be 10-72 characters long");
    });
});

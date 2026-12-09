import { createHash, createHmac, hkdfSync } from "node:crypto";
import { zeeliVaultRequestedNames, zeeliVaultValueMap, zeeliVaultValuesDigest } from "./zeeli-vault.utils";

describe("Zeeli Vault value digests", () => {
    beforeEach(() => vi.stubEnv("FP_ENCRYPTION_KEY", "test-encryption-key"));
    afterEach(() => vi.unstubAllEnvs());

    it("is an HMAC-SHA256 of the sorted name and value pairs, keyed by HKDF from the encryption key", () => {
        const encryptionKey = createHash("sha256").update("test-encryption-key").digest();
        const key = hkdfSync("sha256", encryptionKey, Buffer.alloc(0), "fastploy/zeeli-vault/values-digest/v1", 32);
        const expected = createHmac("sha256", Buffer.from(key))
            .update(
                JSON.stringify([
                    ["A", "1"],
                    ["B", "two\nlines"],
                ]),
            )
            .digest("base64url");

        expect(zeeliVaultValuesDigest({ B: "two\nlines", A: "1" })).toBe(expected);
    });

    it("depends on every name and value, not on their order", () => {
        const digest = zeeliVaultValuesDigest({ A: "1", B: "2" });
        expect(zeeliVaultValuesDigest({ B: "2", A: "1" })).toBe(digest);
        expect(zeeliVaultValuesDigest({ A: "1", B: "3" })).not.toBe(digest);
        expect(zeeliVaultValuesDigest({ A: "1", C: "2" })).not.toBe(digest);
        expect(zeeliVaultValuesDigest({ A: "1" })).not.toBe(digest);
        // Names and values cannot run into each other.
        expect(zeeliVaultValuesDigest({ AB: "" })).not.toBe(zeeliVaultValuesDigest({ A: "B" }));
    });

    it("changes with the encryption key", () => {
        const digest = zeeliVaultValuesDigest({ A: "1" });
        vi.stubEnv("FP_ENCRYPTION_KEY", "another-key");
        expect(zeeliVaultValuesDigest({ A: "1" })).not.toBe(digest);
    });
});

describe("Zeeli Vault selections", () => {
    const values = [
        { name: "A", value: "1" },
        { name: "B", value: "$HOME" },
    ];

    it("maps Vault's values literally, keeping only the requested names", () => {
        expect(zeeliVaultValueMap(values)).toEqual({ A: "1", B: "$HOME" });
        expect(zeeliVaultValueMap(values, ["B", "MISSING"])).toEqual({ B: "$HOME" });
    });

    it("asks for the selected names only when the App selects keys", () => {
        expect(zeeliVaultRequestedNames({ vaultSelection: "SELECTED", vaultKeys: ["A"] })).toEqual(["A"]);
        expect(zeeliVaultRequestedNames({ vaultSelection: "ALL", vaultKeys: ["A"] })).toBeUndefined();
    });
});

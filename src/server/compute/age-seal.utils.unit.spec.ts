import { generateKeyPairSync } from "node:crypto";
import { openSealed as decrypt } from "@/__tests__/age-open-test.utils";
import { AgeRecipientUtils } from "./age-recipient.utils";
import { AgeSealUtils } from "./age-seal.utils";

describe("AgeSealUtils", () => {
    const pair = generateKeyPairSync("x25519");
    const publicKey = Buffer.from(pair.publicKey.export({ format: "jwk" }).x ?? "", "base64url");
    const recipient = AgeRecipientUtils.encode(publicKey);

    it("seals to a recipient as age does, in one chunk or many, and never the same twice", () => {
        for (const plaintext of [
            Buffer.from("-----BEGIN PRIVATE KEY-----\nkey\n"),
            Buffer.alloc(150_000, 7),
            Buffer.alloc(0),
        ]) {
            const sealed = AgeSealUtils.seal(recipient, plaintext);
            expect(sealed.includes(plaintext.subarray(0, 16)) && plaintext.length > 0).toBe(false);
            expect(decrypt(sealed, pair.privateKey, publicKey)).toEqual(plaintext);
        }
        const once = AgeSealUtils.seal(recipient, Buffer.from("same"));
        expect(AgeSealUtils.seal(recipient, Buffer.from("same"))).not.toEqual(once);
    });

    it("reads the public key of a recipient, and refuses anything else", () => {
        expect(AgeRecipientUtils.publicKey(recipient)).toEqual(publicKey);
        expect(() => AgeSealUtils.seal("ed25519:abc", Buffer.from("x"))).toThrow("Not an age X25519 recipient.");
    });
});

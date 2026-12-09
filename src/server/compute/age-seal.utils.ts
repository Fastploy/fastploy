import {
    createCipheriv,
    createHmac,
    createPublicKey,
    diffieHellman,
    generateKeyPairSync,
    hkdfSync,
    randomBytes,
} from "node:crypto";
import { AgeRecipientUtils } from "./age-recipient.utils";

/** age v1, as `filippo.io/age` opens it: https://github.com/C2SP/C2SP/blob/main/age.md */

const VERSION_LINE = "age-encryption.org/v1";
const X25519_LABEL = "age-encryption.org/v1/X25519";
const CHUNK = 64 * 1024;

const base64 = (bytes: Buffer) => bytes.toString("base64").replace(/=+$/, "");
const hkdf = (key: Buffer, salt: Buffer, info: string) => Buffer.from(hkdfSync("sha256", key, salt, info, 32));

function chacha(key: Buffer, nonce: Buffer, plaintext: Buffer) {
    const cipher = createCipheriv("chacha20-poly1305", key, nonce, { authTagLength: 16 });
    return Buffer.concat([cipher.update(plaintext), cipher.final(), cipher.getAuthTag()]);
}

function x25519Stanza(recipient: Buffer, fileKey: Buffer) {
    const ephemeral = generateKeyPairSync("x25519");
    const share = Buffer.from(ephemeral.publicKey.export({ format: "jwk" }).x ?? "", "base64url");
    const theirs = createPublicKey({
        key: { kty: "OKP", crv: "X25519", x: recipient.toString("base64url") },
        format: "jwk",
    });
    const shared = diffieHellman({ privateKey: ephemeral.privateKey, publicKey: theirs });
    if (shared.every((byte) => byte === 0)) throw new Error("The recipient is a low-order point.");
    const wrapKey = hkdf(shared, Buffer.concat([share, recipient]), X25519_LABEL);
    return `-> X25519 ${base64(share)}\n${base64(chacha(wrapKey, Buffer.alloc(12), fileKey))}\n`;
}

/** An 11-byte counter and a last-chunk flag form each chunk's nonce. */
function payload(fileKey: Buffer, plaintext: Buffer) {
    const nonce = randomBytes(16);
    const key = hkdf(fileKey, nonce, "payload");
    const chunks = [nonce];
    const count = Math.max(1, Math.ceil(plaintext.length / CHUNK));
    for (let index = 0; index < count; index++) {
        const chunkNonce = Buffer.alloc(12);
        chunkNonce.writeUIntBE(index, 5, 6);
        chunkNonce[11] = index === count - 1 ? 1 : 0;
        chunks.push(chacha(key, chunkNonce, plaintext.subarray(index * CHUNK, (index + 1) * CHUNK)));
    }
    return Buffer.concat(chunks);
}

export const AgeSealUtils = {
    seal(recipient: string, plaintext: Buffer): Buffer {
        const fileKey = randomBytes(16);
        const header = `${VERSION_LINE}\n${x25519Stanza(AgeRecipientUtils.publicKey(recipient), fileKey)}---`;
        const mac = createHmac("sha256", hkdf(fileKey, Buffer.alloc(0), "header"))
            .update(header)
            .digest();
        return Buffer.concat([Buffer.from(`${header} ${base64(mac)}\n`), payload(fileKey, plaintext)]);
    },
};

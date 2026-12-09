import {
    createDecipheriv,
    createHmac,
    type createPrivateKey,
    createPublicKey,
    diffieHellman,
    hkdfSync,
} from "node:crypto";

const hkdf = (key: Buffer, salt: Buffer, info: string) => Buffer.from(hkdfSync("sha256", key, salt, info, 32));

function open(key: Buffer, nonce: Buffer, sealed: Buffer) {
    const decipher = createDecipheriv("chacha20-poly1305", key, nonce, { authTagLength: 16 });
    decipher.setAuthTag(sealed.subarray(-16));
    return Buffer.concat([decipher.update(sealed.subarray(0, -16)), decipher.final()]);
}

function check(condition: boolean, what: string) {
    if (!condition) throw new Error(`Not age ciphertext for this key: ${what}.`);
}

/** age's decryption, step by step, so a test checks the format rather than trusting a second copy of the code. */
export function openSealed(sealed: Buffer, privateKey: ReturnType<typeof createPrivateKey>, recipient: Buffer) {
    const end = sealed.indexOf("\n---") + 4;
    const header = sealed.subarray(0, end).toString();
    const [version, stanza = "", body = ""] = header.split("\n");
    check(version === "age-encryption.org/v1", "the version line");
    const [arrow, type, shareText = ""] = stanza.split(" ");
    check(arrow === "->" && type === "X25519", "one X25519 stanza");
    const share = Buffer.from(shareText, "base64");
    const shared = diffieHellman({
        privateKey,
        publicKey: createPublicKey({
            key: { kty: "OKP", crv: "X25519", x: share.toString("base64url") },
            format: "jwk",
        }),
    });
    const fileKey = open(
        hkdf(shared, Buffer.concat([share, recipient]), "age-encryption.org/v1/X25519"),
        Buffer.alloc(12),
        Buffer.from(body, "base64"),
    );
    const macEnd = sealed.indexOf("\n", end);
    const mac = createHmac("sha256", hkdf(fileKey, Buffer.alloc(0), "header"))
        .update(header)
        .digest();
    check(sealed.subarray(end + 1, macEnd).toString() === mac.toString("base64").replace(/=+$/, ""), "the MAC");
    const rest = sealed.subarray(macEnd + 1);
    const key = hkdf(fileKey, rest.subarray(0, 16), "payload");
    const chunks: Buffer[] = [];
    const sealedChunk = 64 * 1024 + 16;
    for (let offset = 16, index = 0; offset < rest.length; offset += sealedChunk, index++) {
        const nonce = Buffer.alloc(12);
        nonce.writeUIntBE(index, 5, 6);
        nonce[11] = offset + sealedChunk >= rest.length ? 1 : 0;
        chunks.push(open(key, nonce, rest.subarray(offset, offset + sealedChunk)));
    }
    return Buffer.concat(chunks);
}

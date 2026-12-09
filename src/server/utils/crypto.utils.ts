import crypto from "node:crypto";
import { ServiceException } from "@/shared/model/service.exception.model";
/** For finding stored values without decrypting them. */
export const CIPHERTEXT_PATTERN = "^v1:[A-Za-z0-9+/]{16}:[A-Za-z0-9+/]{22}==:[A-Za-z0-9+/]*={0,2}$";

type Ciphertext = { iv: Buffer; authTag: Buffer; encrypted: Buffer };

function deriveKey(secret: string): Buffer {
    return crypto.createHash("sha256").update(secret).digest();
}

/** Set only until every stored value is encrypted with the current one. */
function previousKey(): Buffer | undefined {
    const secret = process.env.FP_ENCRYPTION_KEY_PREVIOUS;
    return secret ? deriveKey(secret) : undefined;
}

function parseCiphertext(ciphertext: string): Ciphertext {
    const parts = ciphertext.split(":");
    const [version, ivB64, authTagB64, encryptedB64] = parts;
    if (parts.length !== 4 || version !== CryptoUtils.VERSION || !ivB64 || !authTagB64 || encryptedB64 === undefined) {
        throw new Error("Invalid ciphertext format.");
    }
    const iv = Buffer.from(ivB64, "base64");
    const authTag = Buffer.from(authTagB64, "base64");
    if (iv.length !== 12 || authTag.length !== 16) {
        throw new Error("Invalid ciphertext format.");
    }
    return { iv, authTag, encrypted: Buffer.from(encryptedB64, "base64") };
}

function decryptWith(key: Buffer, { iv, authTag, encrypted }: Ciphertext): string {
    const decipher = crypto.createDecipheriv(CryptoUtils.ALGORITHM, key, iv);
    decipher.setAuthTag(authTag);
    return decipher.update(encrypted) + decipher.final("utf-8");
}

export const CryptoUtils = {
    ALGORITHM: "aes-256-gcm" as const,
    VERSION: "v1" as const,
    getKey(): Buffer {
        const secret = process.env.FP_ENCRYPTION_KEY;
        if (!secret) {
            throw new Error("FP_ENCRYPTION_KEY environment variable is not set.");
        }
        return deriveKey(secret);
    },
    /** AES-256-GCM, as `v1:iv:authTag:ciphertext`. */
    encrypt(plaintext: string): string {
        const key = CryptoUtils.getKey();
        const iv = crypto.randomBytes(12); // 96-bit IV recommended for GCM
        const cipher = crypto.createCipheriv(CryptoUtils.ALGORITHM, key, iv);
        const encrypted = Buffer.concat([cipher.update(plaintext, "utf-8"), cipher.final()]);
        const authTag = cipher.getAuthTag();
        return [
            CryptoUtils.VERSION,
            iv.toString("base64"),
            authTag.toString("base64"),
            encrypted.toString("base64"),
        ].join(":");
    },
    /** During a key rotation, also tries FP_ENCRYPTION_KEY_PREVIOUS. GCM authentication makes the wrong key fail. */
    decrypt(ciphertext: string): string {
        const parsed = parseCiphertext(ciphertext);
        const previous = previousKey();
        try {
            return decryptWith(CryptoUtils.getKey(), parsed);
        } catch (error) {
            if (!previous) throw error;
            return decryptWith(previous, parsed);
        }
    },
    /** Undefined when the current key already reads it. Throws when neither key does. */
    reencrypt(ciphertext: string): string | undefined {
        const parsed = parseCiphertext(ciphertext);
        try {
            decryptWith(CryptoUtils.getKey(), parsed);
            return undefined;
        } catch {
            const previous = previousKey();
            if (!previous) throw new Error("The current encryption key cannot read this value.");
            return CryptoUtils.encrypt(decryptWith(previous, parsed));
        }
    },
    /** At least one uppercase, lowercase, digit and special character; length 10 to 72. */
    generateStrongPassword(length = 35): string {
        if (!Number.isInteger(length) || length < 10 || length > 72) {
            throw new ServiceException("Password must be 10-72 characters long");
        }
        const uppercase = "ABCDEFGHIJKLMNOPQRSTUVWXYZ";
        const lowercase = "abcdefghijklmnopqrstuvwxyz";
        const numbers = "0123456789";
        const special = "!$%*()-_+[]{},.";
        const all = uppercase + lowercase + numbers + special;

        const required = [
            uppercase[crypto.randomInt(uppercase.length)],
            lowercase[crypto.randomInt(lowercase.length)],
            numbers[crypto.randomInt(numbers.length)],
            special[crypto.randomInt(special.length)],
        ];
        const remaining = Array.from(
            {
                length: length - required.length,
            },
            () => all[crypto.randomInt(all.length)],
        );
        const combined = [...required, ...remaining];

        // So the required characters do not sit at predictable positions.
        for (let i = combined.length - 1; i > 0; i--) {
            const j = crypto.randomInt(i + 1);
            [combined[i], combined[j]] = [combined[j], combined[i]];
        }
        return combined.join("");
    },
};

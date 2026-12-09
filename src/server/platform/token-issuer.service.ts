import {
    createHash,
    createPrivateKey,
    createPublicKey,
    generateKeyPairSync,
    type KeyObject,
    randomUUID,
    sign,
} from "node:crypto";
import type { TokenSigningKey } from "@prisma/client";
import dataAccess from "../adapters/db.client";
import { CryptoUtils } from "../utils/crypto.utils";
import { requiredPublicOrigin } from "../utils/public-origin.utils";

const DAY_MS = 24 * 60 * 60_000;
const ROTATE_AFTER_MS = 30 * DAY_MS;
/** A new key is published this long before it signs, so a verifier's cached key set (max-age 300 s) holds it. */
const PUBLISH_BEFORE_USE_MS = 10 * 60_000;
/**
 * A retired key stays published this long: a token it signed lives at most 10 minutes (the Zeeli Vault link
 * request, `LINK_REQUEST_LIFETIME_SECONDS`), verifiers cache the key set for 5 minutes, and the rest is room for
 * clock skew. Longer would only keep a key that may have leaked usable.
 */
const RETIRED_KEY_PUBLISHED_MS = 30 * 60_000;

const encode = (value: object) => Buffer.from(JSON.stringify(value)).toString("base64url");

/** RFC 7638 thumbprint: the required members in lexicographic order. */
function publicJwk(key: KeyObject) {
    const { kty, crv, x, y } = createPublicKey(key).export({ format: "jwk" });
    const kid = createHash("sha256").update(JSON.stringify({ crv, kty, x, y })).digest("base64url");
    return { kid, kty, crv, x, y };
}

/**
 * Nothing when it does not decrypt with FP_ENCRYPTION_KEY or does not match its `kid`, so a row written into the
 * database without the encryption key is never published.
 */
function verifiedPublicJwk({ kid, encryptedPrivateKey }: Pick<TokenSigningKey, "kid" | "encryptedPrivateKey">) {
    try {
        const jwk = publicJwk(createPrivateKey(CryptoUtils.decrypt(encryptedPrivateKey)));
        return jwk.kid === kid ? jwk : undefined;
    } catch {
        return undefined;
    }
}

/**
 * Services such as Zeeli Vault verify its short-lived ES256 JWTs against `/.well-known/jwks.json`, so Fastploy never
 * holds their long-lived credentials.
 */
class TokenIssuerService {
    issuer() {
        return requiredPublicOrigin();
    }

    openIdConfiguration() {
        const issuer = this.issuer();
        return {
            issuer,
            jwks_uri: `${issuer}/.well-known/jwks.json`,
            id_token_signing_alg_values_supported: ["ES256"],
        };
    }

    /** Each public key is derived from its decrypted private key, never read from the database on its own. */
    async jwks() {
        const rows = await dataAccess.client.tokenSigningKey.findMany({
            where: {
                OR: [{ retiredAt: null }, { retiredAt: { gt: new Date(Date.now() - RETIRED_KEY_PUBLISHED_MS) } }],
            },
            orderBy: { createdAt: "desc" },
            select: { kid: true, encryptedPrivateKey: true },
        });
        return {
            keys: rows.flatMap((row) => {
                const jwk = verifiedPublicJwk(row);
                return jwk ? [{ ...jwk, alg: "ES256", use: "sig" }] : [];
            }),
        };
    }

    /** `jti` is random and single-use. */
    async sign(claims: Record<string, unknown>, lifetimeSeconds: number): Promise<string> {
        const key = await this.signingKey();
        const now = Math.floor(Date.now() / 1000);
        const header = encode({ alg: "ES256", typ: "JWT", kid: key.kid });
        const payload = encode({
            ...claims,
            iss: this.issuer(),
            iat: now,
            nbf: now,
            exp: now + lifetimeSeconds,
            jti: randomUUID(),
        });
        const signature = sign("sha256", Buffer.from(`${header}.${payload}`), {
            key: createPrivateKey(CryptoUtils.decrypt(key.encryptedPrivateKey)),
            dsaEncoding: "ieee-p1363",
        });
        return `${header}.${payload}.${signature.toString("base64url")}`;
    }

    /**
     * The first key signs at once. Later keys are created when the newest is 30 days old and take over once published
     * long enough.
     */
    private async signingKey(): Promise<TokenSigningKey> {
        const now = Date.now();
        const active = await dataAccess.client.tokenSigningKey.findMany({
            where: { retiredAt: null },
            orderBy: { createdAt: "desc" },
        });
        const newest = active[0] ?? (await this.createKey());
        if (now - newest.createdAt.getTime() > ROTATE_AFTER_MS) await this.createKey();
        const current = active.find(({ createdAt }) => now - createdAt.getTime() >= PUBLISH_BEFORE_USE_MS) ?? newest;
        const replaced = active.filter(({ createdAt }) => createdAt < current.createdAt).map(({ kid }) => kid);
        if (replaced.length > 0) {
            await dataAccess.client.tokenSigningKey.updateMany({
                where: { kid: { in: replaced }, retiredAt: null },
                data: { retiredAt: new Date(now) },
            });
        }
        return current;
    }

    private async createKey() {
        const { privateKey } = generateKeyPairSync("ec", { namedCurve: "P-256" });
        return dataAccess.client.tokenSigningKey.create({
            data: {
                kid: publicJwk(privateKey).kid,
                encryptedPrivateKey: CryptoUtils.encrypt(privateKey.export({ format: "pem", type: "pkcs8" }) as string),
            },
        });
    }
}

const tokenIssuerService = new TokenIssuerService();
export default tokenIssuerService;

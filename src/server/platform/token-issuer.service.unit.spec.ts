import { createHash, createPublicKey, generateKeyPairSync, verify } from "node:crypto";
import type { TokenSigningKey } from "@prisma/client";

type Where = { retiredAt?: null; kid?: { in: string[] }; OR?: [{ retiredAt: null }, { retiredAt: { gt: Date } }] };

const store = vi.hoisted(() => ({ rows: [] as TokenSigningKey[] }));

function matches(row: TokenSigningKey, where: Where) {
    if (where.OR) return row.retiredAt === null || row.retiredAt > where.OR[1].retiredAt.gt;
    if (where.kid && !where.kid.in.includes(row.kid)) return false;
    return where.retiredAt === undefined || row.retiredAt === null;
}

vi.mock("@/server/adapters/db.client", () => ({
    default: {
        client: {
            tokenSigningKey: {
                findMany: async ({ where }: { where: Where }) =>
                    store.rows
                        .filter((row) => matches(row, where))
                        .sort((left, right) => right.createdAt.getTime() - left.createdAt.getTime()),
                create: async ({ data }: { data: Omit<TokenSigningKey, "createdAt" | "retiredAt"> }) => {
                    const row = { ...data, createdAt: new Date(), retiredAt: null };
                    store.rows.push(row);
                    return row;
                },
                updateMany: async ({ where, data }: { where: Where; data: { retiredAt: Date } }) => {
                    const rows = store.rows.filter((row) => matches(row, where));
                    for (const row of rows) row.retiredAt = data.retiredAt;
                    return { count: rows.length };
                },
            },
        },
    },
}));

import { jwks as getJwks, openIdConfiguration as getOpenIdConfiguration } from "@/api/raw/well-known";
import tokenIssuerService from "@/server/platform/token-issuer.service";
import { CryptoUtils } from "@/server/utils/crypto.utils";

const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;

const decode = (part: string) => JSON.parse(Buffer.from(part, "base64url").toString("utf8"));

/** Verifies a token the way Zeeli Vault does: with the key its `kid` names in the published JWKS. */
async function verifyWithJwks(token: string) {
    const [header, payload, signature] = token.split(".");
    const { keys } = await tokenIssuerService.jwks();
    const jwk = keys.find(({ kid }) => kid === decode(header).kid);
    if (!jwk) return false;
    return verify(
        "sha256",
        Buffer.from(`${header}.${payload}`),
        { key: createPublicKey({ key: jwk, format: "jwk" }), dsaEncoding: "ieee-p1363" },
        Buffer.from(signature, "base64url"),
    );
}

beforeEach(() => {
    store.rows = [];
    vi.stubEnv("PUBLIC_URL", "https://app.fastploy.test/ignored-path");
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-09-23T12:00:00Z"));
});
afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllEnvs();
});

describe("TokenIssuerService", () => {
    it("publishes discovery and keys without authentication, cacheable for five minutes", async () => {
        const discovery = await getOpenIdConfiguration();
        expect(discovery.headers.get("cache-control")).toBe("public, max-age=300");
        expect(await discovery.json()).toEqual({
            issuer: "https://app.fastploy.test",
            jwks_uri: "https://app.fastploy.test/.well-known/jwks.json",
            id_token_signing_alg_values_supported: ["ES256"],
        });

        expect(await (await getJwks()).json()).toEqual({ keys: [] });
        await tokenIssuerService.sign({ sub: "first-use" }, 300);
        const jwks = await getJwks();
        expect(jwks.headers.get("cache-control")).toBe("public, max-age=300");
        const [key] = (await jwks.json()).keys;
        expect(Object.keys(key).sort()).toEqual(["alg", "crv", "kid", "kty", "use", "x", "y"]);
        expect(key).toMatchObject({ kty: "EC", crv: "P-256", alg: "ES256", use: "sig" });
    });

    it("signs ES256 JWTs with the issuer's claims that verify against the published key", async () => {
        const token = await tokenIssuerService.sign({ sub: "subject", iss: "https://forged.test", exp: 1 }, 300);
        const [header, payload] = token.split(".");
        expect(decode(header)).toEqual({ alg: "ES256", typ: "JWT", kid: store.rows[0].kid });
        const claims = decode(payload);
        const now = Date.parse("2026-09-23T12:00:00Z") / 1000;
        expect(claims).toMatchObject({ sub: "subject", iss: "https://app.fastploy.test", iat: now, nbf: now });
        expect(claims.exp).toBe(now + 300);
        expect(claims.jti).toMatch(/^[0-9a-f-]{36}$/);
        expect(await verifyWithJwks(token)).toBe(true);

        const tampered = `${header}.${Buffer.from(JSON.stringify({ ...claims, sub: "other" })).toString("base64url")}.${token.split(".")[2]}`;
        expect(await verifyWithJwks(tampered)).toBe(false);
        const second = decode((await tokenIssuerService.sign({}, 600)).split(".")[1]);
        expect(second.jti).not.toBe(claims.jti);
        expect(second.exp - second.iat).toBe(600);
        expect(store.rows).toHaveLength(1);
    });

    it("stores only the encrypted private key and names it by its RFC 7638 thumbprint", async () => {
        await tokenIssuerService.sign({}, 300);
        const [row] = store.rows;
        expect(row.encryptedPrivateKey).toMatch(/^v1:/);
        expect(row.encryptedPrivateKey).not.toContain("PRIVATE KEY");
        expect(CryptoUtils.decrypt(row.encryptedPrivateKey)).toContain("-----BEGIN PRIVATE KEY-----");
        expect(Object.keys(row).sort()).toEqual(["createdAt", "encryptedPrivateKey", "kid", "retiredAt"]);
        const [{ crv, kty, x, y }] = (await tokenIssuerService.jwks()).keys;
        expect(row.kid).toBe(createHash("sha256").update(JSON.stringify({ crv, kty, x, y })).digest("base64url"));
    });

    it("publishes only keys whose private key decrypts and matches its kid", async () => {
        await tokenIssuerService.sign({}, 300);
        const [genuine] = store.rows;
        const forged = generateKeyPairSync("ec", { namedCurve: "P-256" }).privateKey.export({
            format: "pem",
            type: "pkcs8",
        }) as string;
        const row = (kid: string, encryptedPrivateKey: string) => ({
            kid,
            encryptedPrivateKey,
            createdAt: new Date(),
            retiredAt: null,
        });
        store.rows.push(
            // Written without FP_ENCRYPTION_KEY: it does not decrypt.
            row("forged-plain", forged),
            row("forged-ciphertext", "v1:AAAA:AAAA:AAAA"),
            // A real key under another key's name.
            row("copied", genuine.encryptedPrivateKey),
        );

        expect((await tokenIssuerService.jwks()).keys.map(({ kid }) => kid)).toEqual([genuine.kid]);
    });

    it("rotates after 30 days: publishes the new key first and keeps the retired one published for 30 minutes", async () => {
        const firstToken = await tokenIssuerService.sign({}, 300);
        const first = store.rows[0].kid;
        const kidOf = (token: string) => decode(token.split(".")[0]).kid;

        vi.setSystemTime(Date.now() + 30 * DAY + MINUTE);
        expect(kidOf(await tokenIssuerService.sign({}, 300))).toBe(first);
        expect(store.rows).toHaveLength(2);
        const second = store.rows[1].kid;
        expect((await tokenIssuerService.jwks()).keys.map(({ kid }) => kid)).toEqual([second, first]);

        vi.setSystemTime(Date.now() + 5 * MINUTE);
        expect(kidOf(await tokenIssuerService.sign({}, 300))).toBe(first);

        vi.setSystemTime(Date.now() + 5 * MINUTE);
        const rotated = await tokenIssuerService.sign({}, 300);
        expect(kidOf(rotated)).toBe(second);
        expect(store.rows[0].retiredAt).toEqual(new Date());
        expect(store.rows).toHaveLength(2);
        expect(await verifyWithJwks(firstToken)).toBe(true);
        expect(await verifyWithJwks(rotated)).toBe(true);

        vi.setSystemTime(Date.now() + 29 * MINUTE);
        expect((await tokenIssuerService.jwks()).keys.map(({ kid }) => kid)).toEqual([second, first]);
        vi.setSystemTime(Date.now() + 2 * MINUTE);
        expect((await tokenIssuerService.jwks()).keys.map(({ kid }) => kid)).toEqual([second]);
        expect(await verifyWithJwks(firstToken)).toBe(false);
    });

    it("needs PUBLIC_URL to name itself", async () => {
        vi.stubEnv("PUBLIC_URL", "");
        expect(() => tokenIssuerService.openIdConfiguration()).toThrow("PUBLIC_URL is not configured.");
    });
});

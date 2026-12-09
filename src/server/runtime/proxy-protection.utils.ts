import { createHmac, hkdfSync } from "node:crypto";
import { hash as bcryptHash } from "bcrypt";
import { routeAccessCookieName, routeAccessVerifyUrl } from "../domains/route-access.utils";
import { CryptoUtils } from "../utils/crypto.utils";
import type { PlanProtection } from "./proxy-plan.utils";

/**
 * The proxy remembers a checked login for a minute per visitor, so a page and its assets cost one comparison: bcrypt's
 * default cost is affordable.
 */
const BCRYPT_COST = 10;
const BCRYPT_ALPHABET = "./ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789";
const MAX_REMEMBERED = 10_000;

type ProtectedApp = {
    id: string;
    protection: string;
    appBasicAuths: { id: string; username: string; password: string }[];
};

const remembered = globalThis as unknown as { fastployLoginHashes?: Map<string, Promise<string>> };

/**
 * Each password is a bcrypt hash, never in clear text. Password protection without logins lets nobody in, so a new
 * protection never opens the App.
 */
export async function proxyProtection(app: ProtectedApp): Promise<PlanProtection | null> {
    if (app.protection === "TEAM") {
        return {
            kind: "team",
            logins: [],
            verifyUrl: routeAccessVerifyUrl(app.id),
            cookie: routeAccessCookieName(app.id),
        };
    }
    if (app.protection !== "PASSWORD") return null;
    const logins = await Promise.all(
        app.appBasicAuths
            .filter(({ password }) => password !== "")
            .map(async (login) => ({ username: login.username, passwordHash: await loginHash(login) })),
    );
    return { kind: "password", logins, verifyUrl: null, cookie: null };
}

/**
 * The salt is a keyed digest of the login and its stored value, so an unchanged App keeps its revision and the salt
 * reveals nothing about the password.
 */
function loginHash(login: { id: string; username: string; password: string }) {
    const digest = keyed(`${login.id}\0${login.username}\0${login.password}`);
    remembered.fastployLoginHashes ??= new Map();
    const cache = remembered.fastployLoginHashes;
    const known = cache.get(digest.toString("hex"));
    if (known) return known;
    if (cache.size >= MAX_REMEMBERED) cache.clear();
    const password = login.password.startsWith(`${CryptoUtils.VERSION}:`)
        ? CryptoUtils.decrypt(login.password)
        : login.password;
    const hashed = bcryptHash(password, `$2b$${BCRYPT_COST}$${bcryptBase64(digest.subarray(0, 16))}`);
    cache.set(digest.toString("hex"), hashed);
    hashed.catch(() => cache.delete(digest.toString("hex")));
    return hashed;
}

function keyed(value: string) {
    const secret = process.env.BETTER_AUTH_SECRET;
    if (!secret) throw new Error("BETTER_AUTH_SECRET is not set.");
    const key = Buffer.from(hkdfSync("sha256", secret, "", "fastploy protection salt", 32));
    return createHmac("sha256", key).update(value).digest();
}

/** 16 bytes become the 22 characters of a salt, in the form every bcrypt reads back the same. */
export function bcryptBase64(bytes: Uint8Array) {
    let text = "";
    for (let index = 0; index < bytes.length; index += 3) {
        const [a, b = 0, c = 0] = bytes.subarray(index, index + 3);
        text += BCRYPT_ALPHABET[a >> 2];
        text += BCRYPT_ALPHABET[((a & 0x03) << 4) | (b >> 4)];
        if (index + 1 >= bytes.length) break;
        text += BCRYPT_ALPHABET[((b & 0x0f) << 2) | (c >> 6)];
        if (index + 2 >= bytes.length) break;
        text += BCRYPT_ALPHABET[c & 0x3f];
    }
    return text;
}

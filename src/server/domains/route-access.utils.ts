import { createHmac, hkdfSync, timingSafeEqual } from "node:crypto";
import { requiredPublicOrigin } from "../utils/public-origin.utils";

const TOKEN_PARAM = "fastploy_token";
/** Always the last parameter of the address it was added to. */
const HAND_OFF = new RegExp(`[?&]${TOKEN_PARAM}=([^&]*)$`);
/** Then Fastploy checks the membership again, without asking. */
const COOKIE_SECONDS = 60 * 60;
/** The hand-off is used within a redirect, so it expires almost at once. */
const TOKEN_SECONDS = 60;

type Kind = "token" | "cookie";
/** Valid until `exp` (seconds since the epoch). */
type Grant = { app: string; host: string; user: string };
type Claims = Grant & { kind: Kind; exp: number };
type ForwardedRequest = { app: string | null; host: string | null; uri: string | null; cookie?: string };
export type RouteAccessVerdict = { status: 200 | 400 } | { status: 302; location: string; cookie?: string };

export function routeAccessVerifyUrl(appId: string) {
    return `${requiredPublicOrigin()}/api/route-auth/verify?app=${encodeURIComponent(appId)}`;
}

/** One cookie per App, so Apps that share a hostname by path keep their own login. */
export function routeAccessCookieName(appId: string) {
    return `__Host-fastploy-${appId}`;
}

export function withRouteAccessToken(target: URL, grant: Grant, now = Date.now()) {
    const base = `${target.origin}${target.pathname}${target.search}`;
    return `${base}${target.search ? "&" : "?"}${TOKEN_PARAM}=${sign("token", grant, TOKEN_SECONDS, now)}`;
}

/**
 * Answered from signed values alone, with no database read. Every Location is absolute and on the request's own
 * hostname over HTTPS or on the control plane: the proxy refuses any other redirect, so team login is never an open
 * redirect. The proxy remembers a cookie this let through for a minute, so a page and its assets cost one round trip.
 */
export function verifyForwardedRequest(request: ForwardedRequest, now = Date.now()): RouteAccessVerdict {
    const host = forwardedHostname(request.host);
    if (!request.app || !host || !request.uri?.startsWith("/")) return { status: 400 };
    const grant = { app: request.app, host };
    const handOff = HAND_OFF.exec(request.uri);
    const target = `https://${host}${handOff ? request.uri.slice(0, handOff.index) : request.uri}`;
    const claims = handOff && read("token", handOff[1], grant, now);
    if (claims) return { status: 302, location: target, cookie: accessCookie(claims, now) };
    if (read("cookie", request.cookie, grant, now)) return { status: 200 };
    const signIn = new URL("/route-auth", requiredPublicOrigin());
    signIn.search = new URLSearchParams({ app: request.app, return: target }).toString();
    return { status: 302, location: signIn.toString() };
}

/** Maybe with a port, which the address never needs. */
function forwardedHostname(host: string | null) {
    if (!host || !/^[a-z0-9.-]+(:\d+)?$/i.test(host)) return undefined;
    return host.split(":")[0].toLowerCase();
}

function accessCookie(claims: Claims, now: number) {
    const value = sign("cookie", claims, COOKIE_SECONDS, now);
    return `${routeAccessCookieName(claims.app)}=${value}; Path=/; Max-Age=${COOKIE_SECONDS}; Secure; HttpOnly; SameSite=Lax`;
}

/** HMAC with a key of its own, derived from the authentication secret, so nothing else's signature fits. */
function mac(payload: string) {
    const secret = process.env.BETTER_AUTH_SECRET;
    if (!secret) throw new Error("BETTER_AUTH_SECRET is not set.");
    const key = Buffer.from(hkdfSync("sha256", secret, "", "fastploy route access", 32));
    return createHmac("sha256", key).update(payload).digest("base64url");
}

function sign(kind: Kind, { app, host, user }: Grant, seconds: number, now: number) {
    const claims: Claims = { kind, app, host, user, exp: Math.floor(now / 1_000) + seconds };
    const payload = Buffer.from(JSON.stringify(claims)).toString("base64url");
    return `${payload}.${mac(payload)}`;
}

/** Undefined for anything else. */
function read(kind: Kind, value: string | undefined, grant: Omit<Grant, "user">, now: number) {
    const [payload, signature, ...rest] = value?.split(".") ?? [];
    if (!payload || !signature || rest.length > 0) return undefined;
    const [expected, given] = [Buffer.from(mac(payload)), Buffer.from(signature)];
    if (expected.length !== given.length || !timingSafeEqual(expected, given)) return undefined;
    const claims = JSON.parse(Buffer.from(payload, "base64url").toString()) as Claims;
    const valid = claims.kind === kind && claims.app === grant.app && claims.host === grant.host;
    return valid && claims.exp * 1_000 > now ? claims : undefined;
}

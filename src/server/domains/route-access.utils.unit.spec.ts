import {
    type RouteAccessVerdict,
    routeAccessCookieName,
    routeAccessVerifyUrl,
    verifyForwardedRequest,
    withRouteAccessToken,
} from "./route-access.utils";

const NOW = Date.parse("2026-10-06T12:00:00Z");
const grant = { app: "app-web", host: "staging.shop.test", user: "user-1" };
const request = (patch: Partial<Parameters<typeof verifyForwardedRequest>[0]> = {}) => ({
    app: "app-web",
    host: "staging.shop.test",
    uri: "/orders?page=2",
    ...patch,
});
/** The hand-off a team login sends back to `url`, as the verify then sees its URI. */
const handOff = (url = "https://staging.shop.test/orders?page=2", value = grant, at = NOW) =>
    new URL(withRouteAccessToken(new URL(url), value, at));
/** A cookie value the verify set for the App on its hostname. */
function cookieFor(value = grant, at = NOW) {
    const url = handOff(undefined, value, at);
    const verdict = verifyForwardedRequest(
        request({ app: value.app, host: value.host, uri: `${url.pathname}${url.search}` }),
        at,
    );
    if (verdict.status !== 302 || !verdict.cookie) throw new Error("expected a cookie");
    return verdict.cookie.split(";")[0].split("=")[1];
}
const signInLocation = (verdict: RouteAccessVerdict) => {
    if (verdict.status !== 302) throw new Error("expected a redirect");
    return new URL(verdict.location);
};

beforeEach(() => {
    vi.stubEnv("BETTER_AUTH_SECRET", "route-access-test-secret");
    vi.stubEnv("PUBLIC_URL", "https://app.fastploy.test");
});
afterEach(() => vi.unstubAllEnvs());

describe("verifyForwardedRequest", () => {
    it("lets a request with the App's cookie for its hostname through, without anything else", () => {
        expect(verifyForwardedRequest(request({ cookie: cookieFor() }), NOW + 59 * 60_000)).toEqual({ status: 200 });
        expect(routeAccessVerifyUrl("app-web")).toBe("https://app.fastploy.test/api/route-auth/verify?app=app-web");
    });

    it("sends a request without a valid cookie to team login, with the address to come back to", () => {
        const expired = verifyForwardedRequest(request({ cookie: cookieFor() }), NOW + 61 * 60_000);
        for (const verdict of [
            verifyForwardedRequest(request(), NOW),
            expired,
            verifyForwardedRequest(request({ cookie: cookieFor({ ...grant, host: "prod.shop.test" }) }), NOW),
            verifyForwardedRequest(request({ cookie: cookieFor({ ...grant, app: "app-api" }) }), NOW),
            verifyForwardedRequest(request({ cookie: `${cookieFor().split(".")[0]}.forged` }), NOW),
            verifyForwardedRequest(request({ cookie: "not-signed" }), NOW),
            verifyForwardedRequest(request({ cookie: `${cookieFor()}.extra` }), NOW),
        ]) {
            const location = signInLocation(verdict);
            expect(location.origin + location.pathname).toBe("https://app.fastploy.test/route-auth");
            expect(Object.fromEntries(location.searchParams)).toEqual({
                app: "app-web",
                return: "https://staging.shop.test/orders?page=2",
            });
            expect(verdict).not.toHaveProperty("cookie");
        }
    });

    it("refuses a cookie signed with another secret", () => {
        const cookie = cookieFor();
        vi.stubEnv("BETTER_AUTH_SECRET", "another-secret");
        expect(verifyForwardedRequest(request({ cookie }), NOW).status).toBe(302);
    });

    it("swaps a fresh hand-off for a cookie of the App on that hostname and goes back without it", () => {
        const url = handOff();
        expect(url.searchParams.get("page")).toBe("2");
        const verdict = verifyForwardedRequest(request({ uri: `${url.pathname}${url.search}` }), NOW + 30_000);
        expect(verdict).toMatchObject({ status: 302, location: "https://staging.shop.test/orders?page=2" });
        const cookie = verdict.status === 302 ? verdict.cookie : undefined;
        expect(cookie).toMatch(
            /^__Host-fastploy-app-web=[\w-]+\.[\w-]+; Path=\/; Max-Age=3600; Secure; HttpOnly; SameSite=Lax$/,
        );
        expect(routeAccessCookieName("app-web")).toBe("__Host-fastploy-app-web");

        const bare = handOff("https://staging.shop.test/");
        expect(bare.search).toMatch(/^\?fastploy_token=/);
        expect(verifyForwardedRequest(request({ uri: `${bare.pathname}${bare.search}` }), NOW)).toMatchObject({
            location: "https://staging.shop.test/",
        });
    });

    it("refuses a hand-off that expired, was a cookie, or was made for another hostname or App", () => {
        const uri = (url: URL) => `${url.pathname}${url.search}`;
        const cookieAsToken = `/orders?page=2&fastploy_token=${cookieFor()}`;
        for (const [path, at] of [
            [uri(handOff()), NOW + 61_000],
            [cookieAsToken, NOW],
            [uri(handOff("https://prod.shop.test/orders?page=2", { ...grant, host: "prod.shop.test" })), NOW],
            [uri(handOff(undefined, { ...grant, app: "app-api" })), NOW],
        ] as const) {
            const verdict = verifyForwardedRequest(request({ uri: path }), at);
            // Team login again, for the address without the hand-off, so tokens never pile up.
            expect(signInLocation(verdict).searchParams.get("return")).toBe("https://staging.shop.test/orders?page=2");
        }
    });

    it("answers 400 to a question the proxy would never ask, and never redirects off the request's hostname", () => {
        for (const patch of [
            { app: null },
            { host: null },
            { uri: null },
            { uri: "https://evil.test/" },
            { host: "evil.test/path" },
            { host: "user@evil.test" },
        ])
            expect(verifyForwardedRequest(request(patch), NOW)).toEqual({ status: 400 });
        const slashes = verifyForwardedRequest(request({ uri: `//evil.test/${handOff().search}` }), NOW);
        expect(slashes).toMatchObject({ status: 302 });
        expect(new URL(slashes.status === 302 ? slashes.location : "").host).toBe("staging.shop.test");
        // A port in the Host header is dropped; the hostname decides.
        const port = verifyForwardedRequest(request({ host: "STAGING.shop.test:443", cookie: cookieFor() }), NOW);
        expect(port).toEqual({ status: 200 });
    });

    it("needs the authentication secret", () => {
        vi.stubEnv("BETTER_AUTH_SECRET", "");
        expect(() => verifyForwardedRequest(request({ cookie: "a.b" }), NOW)).toThrow("BETTER_AUTH_SECRET is not set.");
    });
});

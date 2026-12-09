import { routeAccessCookieName, verifyForwardedRequest } from "@/server/domains/route-access.utils";

/**
 * Reads only signed values, never the database; the proxy passes any non-2xx answer, with its Location and Set-Cookie,
 * to the visitor.
 */
export function verifyRouteAccess(request: Request) {
    const app = new URL(request.url).searchParams.get("app");
    const verdict = verifyForwardedRequest({
        app,
        host: request.headers.get("x-forwarded-host"),
        uri: request.headers.get("x-forwarded-uri"),
        cookie: app ? cookieOf(request, routeAccessCookieName(app)) : undefined,
    });
    const headers = new Headers({ "Cache-Control": "no-store" });
    if (verdict.status !== 302) return new Response(null, { status: verdict.status, headers });
    headers.set("Location", verdict.location);
    if (verdict.cookie) headers.set("Set-Cookie", verdict.cookie);
    return new Response(null, { status: 302, headers });
}

function cookieOf(request: Request, name: string) {
    for (const pair of (request.headers.get("cookie") ?? "").split(";")) {
        const [key, ...value] = pair.trim().split("=");
        if (key === name) return decodeURIComponent(value.join("="));
    }
    return undefined;
}

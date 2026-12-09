import { getSessionCookie } from "better-auth/cookies";

/** Pages reached before a session exists: sign-in, invitations, a route's team login and the docs. */
const PUBLIC_PAGES = /^\/(auth|accept-invitation|route-auth|docs)(\/|$)/;

/**
 * Reads only the cookie and costs no database query; the dashboard still asks `/me` and sends an expired session to
 * sign-in.
 */
export function signInRedirect(target: string, headers: Headers): string | undefined {
    const url = new URL(target, "http://fastploy.invalid");
    if (PUBLIC_PAGES.test(url.pathname) || getSessionCookie(headers)) return undefined;
    if (url.pathname === "/") return "/auth";
    return `/auth?${new URLSearchParams({ callbackURL: `${url.pathname}${url.search}` })}`;
}

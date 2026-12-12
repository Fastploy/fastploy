export function safeAuthCallback(value: unknown): string {
    if (
        typeof value !== "string" ||
        !value.startsWith("/") ||
        Array.from(value).some(
            (character) => character === "\\" || character.charCodeAt(0) <= 32 || character.charCodeAt(0) === 127,
        )
    )
        return "/";
    const origin = "https://fastploy.invalid";
    try {
        const url = new URL(value, origin);
        return url.origin === origin && !url.pathname.startsWith("//")
            ? `${url.pathname}${url.search}${url.hash}`
            : "/";
    } catch {
        return "/";
    }
}

/**
 * Where an emailed verification link lands: sign-in, which says the email is verified, or why the link failed from the
 * `error` Better Auth adds, then goes on to the callback.
 */
export function verifiedSignInPath(callback: unknown): string {
    const query = new URLSearchParams({ verified: "1" });
    const next = safeAuthCallback(callback);
    if (next !== "/") query.set("callbackURL", next);
    return `/auth?${query}`;
}

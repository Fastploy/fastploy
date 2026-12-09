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

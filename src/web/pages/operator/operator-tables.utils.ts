/** Suspending signs someone out everywhere and blocks sign-in; restoring lets them sign in again. */
export function accountAccessDialog(banned: boolean, who: string) {
    return banned
        ? {
              title: `Restore ${who}?`,
              description: "They can sign in again.",
              okButton: "Restore account",
              destructive: false,
          }
        : {
              title: `Suspend ${who}?`,
              description: "They're signed out everywhere and can't sign in.",
              okButton: "Suspend account",
              destructive: true,
          };
}

const BROWSERS: [RegExp, string][] = [
    [/fastploy-cli\//, "Fastploy CLI"],
    [/Edg\//, "Edge"],
    [/Firefox\//, "Firefox"],
    [/Chrome\//, "Chrome"],
    [/Safari\//, "Safari"],
    [/curl\//, "curl"],
];
const SYSTEMS: [RegExp, string][] = [
    [/iPhone|iPad/, "iOS"],
    [/Android/, "Android"],
    [/Mac OS X|Macintosh/, "macOS"],
    [/Windows/, "Windows"],
    [/Linux/, "Linux"],
];

/** "Chrome on macOS" from a user agent; the raw string stays one hover away. */
export function deviceLabel(userAgent: string | null) {
    if (!userAgent) return "Unknown device";
    const browser = BROWSERS.find(([pattern]) => pattern.test(userAgent))?.[1];
    const system = SYSTEMS.find(([pattern]) => pattern.test(userAgent))?.[1];
    if (browser && system) return `${browser} on ${system}`;
    return browser ?? system ?? userAgent;
}

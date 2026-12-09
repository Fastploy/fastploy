// Preloaded into the Fastploy server under test with `node --import`, so the suite needs no network beyond this
// machine. The app reaches the outside world through `fetch` (Have I Been Pwned, Cloudflare, GitHub, Zeeli Vault,
// the dead-man ping); everything else it talks to is configured to loopback addresses. Loopback requests pass
// through untouched, Have I Been Pwned answers "never breached", and any other host is refused, which the app
// handles as that service being unreachable.

const realFetch = globalThis.fetch;
const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]"]);

function requestUrl(input) {
    if (input instanceof Request) return new URL(input.url);
    return new URL(String(input));
}

globalThis.fetch = async (input, init) => {
    const url = requestUrl(input);
    if (LOOPBACK_HOSTS.has(url.hostname)) return realFetch(input, init);
    // An empty range answer: no breached password shares the hash prefix.
    if (url.hostname === "api.pwnedpasswords.com") return new Response("", { status: 200 });
    // The dead-man check (FP_DEAD_MAN_URL in environment.ts) takes every healthy minute's ping.
    if (url.hostname === "dead-man.fastploy.test") return new Response(null, { status: 200 });
    throw new TypeError(`fetch failed: the e2e environment allows no requests to ${url.hostname}`);
};

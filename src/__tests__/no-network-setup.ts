// Unit tests never reach the network: an answer from a real service depends on the machine and makes a test slow
// or flaky on CI. A test that needs fetch stubs it or serves on loopback; anything else fails as if offline.
const loopback = new Set(["localhost", "127.0.0.1", "[::1]"]);
const realFetch = globalThis.fetch;
globalThis.fetch = async (input, init) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    if (loopback.has(url.hostname)) return realFetch(input, init);
    throw new TypeError(`Unit tests do not reach the network: ${url.origin}`);
};

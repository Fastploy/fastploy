import { isIPv6 } from "node:net";

/**
 * In production every request comes through Cloudflare, which sets `cf-connecting-ip` itself and replaces any client
 * value, so it is the only one trusted there. `x-real-ip` is for a local proxy in development and tests; in production
 * any client could send it.
 */
export function clientAddressHeaders(): string[] {
    return process.env.NODE_ENV === "production" ? ["cf-connecting-ip"] : ["cf-connecting-ip", "x-real-ip"];
}

const WARN_EVERY_MS = 60_000;
let lastWarning = 0;

/**
 * A production request without `cf-connecting-ip` did not come through Cloudflare, which should not happen: it is
 * logged at most once a minute, and such requests share one rate limit bucket.
 */
export function clientAddress(request: Pick<Request, "headers">): string | undefined {
    for (const header of clientAddressHeaders()) {
        const value = request.headers.get(header)?.trim();
        if (value) return value;
    }
    if (process.env.NODE_ENV === "production" && Date.now() - lastWarning >= WARN_EVERY_MS) {
        lastWarning = Date.now();
        console.error(
            "[Client address] A request reached Fastploy without cf-connecting-ip, so not through Cloudflare. Its rate limits count it with every other such request.",
        );
    }
    return undefined;
}

/** IPv6 counts by its /64, which one subscriber usually holds whole and could otherwise walk through. */
export function rateLimitAddress(address: string | undefined): string {
    if (!address) return "unknown";
    const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(address)?.[1];
    if (mapped) return mapped;
    if (!isIPv6(address)) return address;
    const [head = "", tail = ""] = address.toLowerCase().split("::");
    const left = head ? head.split(":") : [];
    const right = tail ? tail.split(":") : [];
    const groups = address.includes("::")
        ? [...left, ...Array<string>(8 - left.length - right.length).fill("0"), ...right]
        : left;
    return `${groups
        .slice(0, 4)
        .map((group) => group.replace(/^0+(?=.)/, ""))
        .join(":")}::/64`;
}

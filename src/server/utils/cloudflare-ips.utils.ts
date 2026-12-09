import { BlockList, isIP } from "node:net";

const REFRESH_INTERVAL_MS = 24 * 60 * 60_000;

/** Cloudflare's published ranges, used until the live list is fetched. */
const FALLBACK_RANGES = {
    ipv4: [
        "173.245.48.0/20",
        "103.21.244.0/22",
        "103.22.200.0/22",
        "103.31.4.0/22",
        "141.101.64.0/18",
        "108.162.192.0/18",
        "190.93.240.0/20",
        "188.114.96.0/20",
        "197.234.240.0/22",
        "198.41.128.0/17",
        "162.158.0.0/15",
        "104.16.0.0/13",
        "104.24.0.0/14",
        "172.64.0.0/13",
        "131.0.72.0/22",
    ],
    ipv6: [
        "2400:cb00::/32",
        "2606:4700::/32",
        "2803:f800::/32",
        "2405:b500::/32",
        "2405:8100::/32",
        "2a06:98c0::/29",
        "2c0f:f248::/32",
    ],
};

type Ranges = { ipv4: string[]; ipv6: string[] };
const cache = globalThis as unknown as {
    fastployCloudflareRanges?: { ranges: Ranges; fetchedAt: number };
    fastployCloudflareRangesRefresh?: Promise<Ranges>;
};

/**
 * A hostname resolving entirely into them is proxied by Cloudflare, a healthy setup rather than a misconfigured record.
 */
async function cloudflareRanges(): Promise<Ranges> {
    const cached = cache.fastployCloudflareRanges;
    if (cached && Date.now() - cached.fetchedAt < REFRESH_INTERVAL_MS) return cached.ranges;
    const ranges = (await fetchRanges()) ?? cached?.ranges ?? FALLBACK_RANGES;
    cache.fastployCloudflareRanges = { ranges, fetchedAt: Date.now() };
    return ranges;
}

export async function isCloudflareAddress(address: string): Promise<boolean> {
    const version = isIP(address);
    if (version === 0) return false;
    const ranges = await cloudflareRanges();
    const blockList = new BlockList();
    for (const range of ranges.ipv4) addSubnet(blockList, range, "ipv4");
    for (const range of ranges.ipv6) addSubnet(blockList, range, "ipv6");
    return blockList.check(address, version === 4 ? "ipv4" : "ipv6");
}

const ADDRESS_REFRESH_MS = 6 * 60 * 60_000;
const ADDRESS_RETRY_MS = 5 * 60_000;
const addressCache = globalThis as unknown as {
    fastployControlPlaneAddress?: { address?: string; checkedAt: number; refreshing?: Promise<void> };
};

/**
 * The outside scan comes from it, so blocking never hides a Server from the scan. Returns the known address and
 * refreshes in the background, so a Server's long poll never waits on Cloudflare; asking 1.1.1.1 by address keeps it on
 * IPv4. The last known address stays when Cloudflare does not answer.
 */
export function controlPlaneAddress(): string | undefined {
    const known = addressCache.fastployControlPlaneAddress;
    const age = Date.now() - (known?.checkedAt ?? 0);
    if ((!known || age >= (known.address ? ADDRESS_REFRESH_MS : ADDRESS_RETRY_MS)) && !known?.refreshing) {
        const refreshing = fetchControlPlaneAddress().then((address) => {
            addressCache.fastployControlPlaneAddress = { address: address ?? known?.address, checkedAt: Date.now() };
        });
        addressCache.fastployControlPlaneAddress = { ...(known ?? { checkedAt: 0 }), refreshing };
    }
    return known?.address;
}

async function fetchControlPlaneAddress(): Promise<string | undefined> {
    try {
        const response = await fetch("https://1.1.1.1/cdn-cgi/trace", {
            cache: "no-store",
            signal: AbortSignal.timeout(10_000),
        });
        if (!response.ok) return undefined;
        const address = /^ip=(.+)$/m.exec(await response.text())?.[1]?.trim();
        return address && isIP(address) === 4 ? address : undefined;
    } catch {
        return undefined;
    }
}

/** Without waiting: a missing or stale copy is fetched in the background. */
export function currentCloudflareRanges(): Ranges {
    const cached = cache.fastployCloudflareRanges;
    if (!cached || Date.now() - cached.fetchedAt >= REFRESH_INTERVAL_MS) {
        cache.fastployCloudflareRangesRefresh ??= cloudflareRanges().finally(() => {
            cache.fastployCloudflareRangesRefresh = undefined;
        });
    }
    return cached?.ranges ?? FALLBACK_RANGES;
}

async function fetchRanges(): Promise<Ranges | undefined> {
    try {
        const response = await fetch("https://api.cloudflare.com/client/v4/ips", {
            cache: "no-store",
            signal: AbortSignal.timeout(10_000),
        });
        if (!response.ok) return undefined;
        const payload = (await response.json()) as {
            success?: boolean;
            result?: { ipv4_cidrs?: string[]; ipv6_cidrs?: string[] };
        };
        const ipv4 = payload.result?.ipv4_cidrs ?? [];
        const ipv6 = payload.result?.ipv6_cidrs ?? [];
        if (!payload.success || ipv4.length === 0) return undefined;
        return { ipv4, ipv6 };
    } catch {
        return undefined;
    }
}

function addSubnet(blockList: BlockList, range: string, family: "ipv4" | "ipv6") {
    const [address, prefix] = range.split("/");
    if (address && prefix) blockList.addSubnet(address, Number(prefix), family);
}

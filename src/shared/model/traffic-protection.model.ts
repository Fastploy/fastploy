import * as z from "zod";
import { isFirewallSource } from "./compute-lockdown.model";

const RATE_LIMITS = ["OFF", "NORMAL", "STRICT", "CUSTOM"] as const;
const RATE_LIMIT_PERIODS = ["SECOND", "MINUTE"] as const;
type RateLimitPeriod = (typeof RATE_LIMIT_PERIODS)[number];

/** Each Web traffic Server's proxy counts on its own: a visitor that reaches several Servers gets this much on each. */
type VisitorLimit = { average: number; period: RateLimitPeriod; burst: number; concurrent: number | null };

/**
 * Normal suits pages that load many assets at once and offices behind one address; Strict suits sign-in forms and
 * APIs that people call by hand.
 */
export const RATE_LIMIT_PRESETS = {
    NORMAL: { average: 30, period: "SECOND", burst: 300, concurrent: 100 },
    STRICT: { average: 5, period: "SECOND", burst: 50, concurrent: 20 },
} as const satisfies Record<string, VisitorLimit>;

/** Up to this many entries: each one is also a firewall rule per App public port. */
export const MAX_ALLOWED_ADDRESSES = 20;
const MAX_RATE = 100_000;

export type TrafficSettings = {
    rateLimit: string;
    rateLimitAverage?: number | null;
    rateLimitPeriod: string;
    rateLimitBurst?: number | null;
    rateLimitConcurrent?: number | null;
    allowedAddresses: string[];
    securityHeaders: boolean;
};

export const DEFAULT_TRAFFIC_SETTINGS: TrafficSettings = {
    rateLimit: "OFF",
    rateLimitAverage: null,
    rateLimitPeriod: "SECOND",
    rateLimitBurst: null,
    rateLimitConcurrent: null,
    allowedAddresses: [],
    securityHeaders: false,
};

/** What one visitor may send, or nothing while the rate limit is off. A burst defaults to the average. */
export function visitorLimit(settings: TrafficSettings): VisitorLimit | undefined {
    if (settings.rateLimit === "NORMAL" || settings.rateLimit === "STRICT")
        return RATE_LIMIT_PRESETS[settings.rateLimit];
    if (settings.rateLimit !== "CUSTOM" || !settings.rateLimitAverage) return undefined;
    return {
        average: settings.rateLimitAverage,
        period: settings.rateLimitPeriod === "MINUTE" ? "MINUTE" : "SECOND",
        burst: settings.rateLimitBurst ?? settings.rateLimitAverage,
        concurrent: settings.rateLimitConcurrent ?? null,
    };
}

/** An IPv4-mapped IPv6 address, as URL writes one (`[::ffff:c000:201]`), back to its IPv4 form. */
function mappedIpv4(hostname: string): string | undefined {
    const match = /^\[::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})\]$/.exec(hostname);
    if (!match) return undefined;
    const [high, low] = [Number.parseInt(match[1], 16), Number.parseInt(match[2], 16)];
    return [high >> 8, high & 255, low >> 8, low & 255].join(".");
}

/**
 * One allowed address in the form the proxy and the firewall compare: IPv6 compressed and lowercase, an IPv4-mapped
 * IPv6 address as IPv4, and a single address without its full-length prefix. Undefined when it is not an address.
 */
export function normalizeAllowedAddress(value: string): string | undefined {
    const entry = value.trim().toLowerCase();
    if (!isFirewallSource(entry)) return undefined;
    const [address, prefix] = entry.split("/");
    if (!address.includes(":")) return prefix === "32" ? address : entry;
    const hostname = new URL(`http://[${address}]`).hostname;
    const ipv4 = mappedIpv4(hostname);
    if (ipv4) {
        if (prefix === undefined || prefix === "128") return ipv4;
        // A mapped range shorter than /96 would reach past the IPv4 addresses.
        return Number(prefix) >= 96 ? `${ipv4}/${Number(prefix) - 96}`.replace(/\/32$/, "") : undefined;
    }
    const canonical = hostname.slice(1, -1);
    return prefix === undefined || prefix === "128" ? canonical : `${canonical}/${prefix}`;
}

/** Allowed addresses, normalized and without duplicates or blank entries; an empty list lets anyone in. */
export const allowedAddressesZodModel = z
    .array(z.string())
    .transform((values) => values.map((value) => value.trim()).filter(Boolean))
    .pipe(z.array(z.string()).max(MAX_ALLOWED_ADDRESSES, `List up to ${MAX_ALLOWED_ADDRESSES} addresses.`))
    .transform((values, context) => {
        const addresses = new Set<string>();
        for (const value of values) {
            const address = normalizeAllowedAddress(value);
            if (address) addresses.add(address);
            else
                context.addIssue({
                    code: "custom",
                    message: `${value} is not an IPv4 or IPv6 address or range, like 203.0.113.7, 198.51.100.0/24 or 2001:db8::/32.`,
                });
        }
        return [...addresses];
    });

const rate = z.number().int().min(1).max(MAX_RATE);

/** Every traffic setting at once, as the dashboard, fastploy.yaml and the REST API save them. */
export const trafficSettingsZodModel = z
    .object({
        rateLimit: z.enum(RATE_LIMITS),
        rateLimitAverage: rate.nullable(),
        rateLimitPeriod: z.enum(RATE_LIMIT_PERIODS),
        rateLimitBurst: rate.nullable(),
        rateLimitConcurrent: z.number().int().min(1).max(10_000).nullable(),
        allowedAddresses: allowedAddressesZodModel,
        securityHeaders: z.boolean(),
    })
    .partial()
    .superRefine((settings, context) => {
        if (settings.rateLimit === "CUSTOM" && !settings.rateLimitAverage)
            context.addIssue({
                code: "custom",
                path: ["rateLimitAverage"],
                message: "Enter how many requests a visitor may send per second or minute.",
            });
    });

export type TrafficSettingsInput = z.input<typeof trafficSettingsZodModel>;

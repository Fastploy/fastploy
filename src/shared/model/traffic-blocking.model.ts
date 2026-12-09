import * as z from "zod";
import { isFirewallSource } from "./compute-lockdown.model";

/** Most blocked addresses a Compute holds; past this, a Cloudflare WAF rule or a country fits better. */
export const MAX_BLOCKED_ADDRESSES = 500;
/**
 * Most country ranges a Compute blocks. nft needs about 1.5 KB of memory per range while it loads them, so this keeps
 * a firewall change under about 250 MB on the Server. The United States alone has about 92,000.
 */
export const MAX_BLOCKED_COUNTRY_RANGES = 150_000;
/** Daily totals of blocked attempts are kept this long. */
export const BLOCKED_TRAFFIC_RETENTION_DAYS = 90;
/** The counter name of blocked addresses in the Server Agent's report; other names are country codes. */
export const BLOCKED_ADDRESSES_SOURCE = "addresses";

const countryCodeZodModel = z.string().regex(/^[A-Z]{2}$/, "Choose a country.");

export const blockedCountriesZodModel = z.array(countryCodeZodModel).max(260);

const blockedAddressExpiryZodModel = z.enum(["NEVER", "HOUR", "DAY", "WEEK", "MONTH"]);
type BlockedAddressExpiry = z.infer<typeof blockedAddressExpiryZodModel>;

export const BLOCKED_ADDRESS_EXPIRY_MS: Record<BlockedAddressExpiry, number | null> = {
    NEVER: null,
    HOUR: 60 * 60_000,
    DAY: 24 * 60 * 60_000,
    WEEK: 7 * 24 * 60 * 60_000,
    MONTH: 30 * 24 * 60 * 60_000,
};

export const blockedAddressFormZodModel = z.object({
    address: z
        .string()
        .trim()
        .min(1, "Enter an address.")
        .max(64)
        .refine(isFirewallSource, "Enter an IP address or a range such as 203.0.113.0/24."),
    note: z.string().trim().max(80).optional(),
    expiry: blockedAddressExpiryZodModel,
});
export type BlockedAddressFormModel = z.infer<typeof blockedAddressFormZodModel>;

export type BlockedAddressView = {
    id: string;
    address: string;
    note: string;
    expiresAt: string | null;
};

/** What turning on "only Cloudflare" would stop: hostnames Cloudflare does not proxy. */
export type CloudflareOnlyImpact = {
    generatedDomains: string[];
    unproxiedHostnames: string[];
    environmentPreviews: number;
};

type BlockedCountryCount = { country: string; packets: number };

export type TrafficBlockingView = {
    lockdownOff: boolean;
    countries: string[];
    addresses: BlockedAddressView[];
    cloudflareOnly: boolean;
    cloudflareOnlyImpact: CloudflareOnlyImpact;
    /** The month of the DB-IP file in use, or null before the first download. */
    countryDataMonth: string | null;
    /** Servers whose Agent is too old to block; blocking skips them until managed maintenance updates them. */
    outdatedServers: string[];
    activity: {
        days: number;
        countries: BlockedCountryCount[];
        addressPackets: number;
    };
    viewer: { address: string | null; country: string | null; addressBlocked: boolean };
};

import * as z from "zod";

/** How a Connect Cloudflare attempt ended, passed back to Integrations as `?cloudflare=`. */
export const cloudflareConnectMessages = {
    connected: "Cloudflare connected.",
    denied: "Cloudflare access was not granted. Connect again when you are ready.",
    invalid: "This Cloudflare connection request is not valid for your account. Start again from Integrations.",
    forbidden: "Only owners and admins can connect Cloudflare.",
    expired: "The connection request expired. Connect Cloudflare again.",
    used: "This connection request was already used. Connect Cloudflare again if it is not connected.",
    failed: "Cloudflare could not be connected. Try again.",
} as const;

/**
 * The scopes a person may decline on Cloudflare's consent page, each with what it lets Fastploy do, worded to follow
 * "Reconnect Cloudflare to allow".
 */
const CLOUDFLARE_OPTIONAL_SCOPE_USES = {
    "zone-settings.read": "reading the zone's SSL/TLS mode",
    "zone-settings.write": "setting SSL/TLS to Full (strict)",
    "analytics.read": "showing traffic analytics",
    "cache.purge": "purging the cache on deploy",
    "account-api-tokens.write": "creating R2 keys",
} as const;

export type CloudflareOptionalScope = keyof typeof CLOUDFLARE_OPTIONAL_SCOPE_USES;

export const CLOUDFLARE_OPTIONAL_SCOPES = Object.keys(CLOUDFLARE_OPTIONAL_SCOPE_USES) as CloudflareOptionalScope[];

/** Cloudflare's consent page starts this sensitive scope switched off, so asking for it again needs a hint. */
export const API_TOKENS_CONSENT_HINT = "On Cloudflare's page, turn on Account API Tokens Write, which starts off.";

export function reconnectToAllow(...scopes: CloudflareOptionalScope[]) {
    const uses = scopes.map((scope) => CLOUDFLARE_OPTIONAL_SCOPE_USES[scope]);
    const listed = uses.length > 1 ? `${uses.slice(0, -1).join(", ")} and ${uses.at(-1)}` : uses.join("");
    const hint = scopes.includes("account-api-tokens.write") ? ` ${API_TOKENS_CONSENT_HINT}` : "";
    return `Reconnect Cloudflare to allow ${listed}.${hint}`;
}

export type CloudflareConnectOutcome = keyof typeof cloudflareConnectMessages;

export function cloudflareConnectOutcome(value: string | null | undefined): CloudflareConnectOutcome | undefined {
    return value && Object.hasOwn(cloudflareConnectMessages, value) ? (value as CloudflareConnectOutcome) : undefined;
}

export type CloudflareConnectionItem = {
    id: string;
    /**
     * The accounts it uses. While Cloudflare refuses the connection, they carry the names Cloudflare last gave
     * them, empty for an account it never named, so the row still says which login to connect again.
     */
    accounts: { id: string; name: string }[];
    /** The Organization's domains whose records this connection writes, by name. */
    domains: string[];
    connectedBy: string | null;
    connectedAt: string;
    /** Why Fastploy cannot use the connection right now, such as a grant revoked in Cloudflare. */
    problem: string | null;
    /**
     * Whether connecting again fixes the problem: Cloudflare revoked the grant or refuses its token. Otherwise
     * Cloudflare did not answer this time, and the connection keeps working once it does.
     */
    reconnect: boolean;
    /** Optional scopes its grant lacks; reconnecting asks for them again. */
    missingScopes: CloudflareOptionalScope[];
    /** Cloudflare did not say which scopes it granted, so Fastploy assumes none of the optional ones. */
    scopesUnknown: boolean;
};

export type CloudflareConnectionView = {
    /** Whether this platform has a Cloudflare OAuth client at all. */
    available: boolean;
    connections: CloudflareConnectionItem[];
};

/** R2 bucket names: 3 to 63 lowercase letters, digits and hyphens, starting and ending with a letter or digit. */
export const r2BucketNameZodModel = z
    .string()
    .trim()
    .regex(/^[a-z0-9][a-z0-9-]{1,61}[a-z0-9]$/, "Use 3 to 63 lowercase letters, digits and hyphens.");

export const r2BucketCreateZodModel = z.object({
    accountId: z.string().trim().min(1),
    bucketName: r2BucketNameZodModel,
});

/** Without `token`, Fastploy creates the bucket's API token itself. */
/** How a person finds the R2 API token Fastploy created in Cloudflare's list of Account API tokens. */
export function r2TokenName(bucketName: string) {
    return `Fastploy – ${bucketName}`;
}

export const r2StorageConnectionZodModel = r2BucketCreateZodModel.extend({
    name: z.string().trim().min(1).max(100),
    token: z.string().trim().min(20, "Paste the token value Cloudflare showed.").optional(),
});
export type R2StorageConnectionModel = z.infer<typeof r2StorageConnectionZodModel>;

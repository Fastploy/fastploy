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

export const r2StorageConnectionZodModel = r2BucketCreateZodModel.extend({
    name: z.string().trim().min(1).max(100),
    token: z.string().trim().min(20, "Paste the token value Cloudflare showed."),
});
export type R2StorageConnectionModel = z.infer<typeof r2StorageConnectionZodModel>;

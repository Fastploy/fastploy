import { ServiceException } from "@/shared/model/service.exception.model";

const BASE_URL = "https://api.cloudflare.com/client/v4";

type CloudflareAccount = { id: string; name: string };
export type CloudflareZone = { id: string; name: string; account: CloudflareAccount };
export type CloudflareSslMode = "off" | "flexible" | "full" | "strict";

/**
 * Cloudflare refused a request: `status` is its HTTP status, `code` its first error code. The message carries both
 * with Cloudflare's own words, so a refusal seen in production names its cause.
 */
export class CloudflareApiError extends ServiceException {
    constructor(
        readonly status: number,
        readonly code: number | undefined,
        detail: string | undefined,
    ) {
        const answer = [`HTTP ${status}`, ...(code === undefined ? [] : [`code ${code}`])].join(", ");
        super(`Cloudflare request failed (${answer})${detail ? `: ${detail}` : ""}`);
        this.name = CloudflareApiError.name;
    }

    /** R2 is not part of the account: Cloudflare's NotEntitled, until someone subscribes to R2. */
    get r2NotEnabled() {
        return this.code === 10042;
    }
}

type Envelope<T> = {
    success: boolean;
    errors?: { code?: number; message?: string }[];
    result: T;
    result_info?: { page: number; total_pages: number };
};

class CloudflareApiAdapter {
    async accounts(token: string): Promise<CloudflareAccount[]> {
        const accounts = await this.list<CloudflareAccount>(token, "/accounts");
        return accounts.map(({ id, name }) => ({ id, name }));
    }

    async zone(token: string, name: string): Promise<CloudflareZone | undefined> {
        const zones = await this.list<CloudflareZone>(
            token,
            `/zones?${new URLSearchParams({ name, status: "active" })}`,
        );
        const zone = zones.find((candidate) => candidate.name.toLowerCase() === name);
        return zone && { id: zone.id, name: zone.name, account: { id: zone.account.id, name: zone.account.name } };
    }

    /** `active`: only zones Cloudflare serves, whose nameservers the registrar already points at it. */
    async zones(token: string, { active = false } = {}): Promise<CloudflareZone[]> {
        const zones = await this.list<CloudflareZone>(token, active ? "/zones?status=active" : "/zones");
        return zones.map(({ id, name, account }) => ({ id, name, account: { id: account.id, name: account.name } }));
    }

    async zoneName(token: string, zoneId: string): Promise<string> {
        const { result } = await this.request<{ name: string }>(token, `/zones/${zoneId}`);
        return result.name.toLowerCase();
    }

    async sslMode(token: string, zoneId: string): Promise<CloudflareSslMode> {
        const { result } = await this.request<{ value: CloudflareSslMode }>(token, `/zones/${zoneId}/settings/ssl`);
        return result.value;
    }

    async setSslMode(token: string, zoneId: string, mode: CloudflareSslMode): Promise<void> {
        await this.request(token, `/zones/${zoneId}/settings/ssl`, {
            method: "PATCH",
            body: JSON.stringify({ value: mode }),
        });
    }

    /** Whether Cloudflare picks the zone's SSL/TLS mode itself (`auto`) or keeps the one set (`custom`). */
    async sslAutomaticMode(token: string, zoneId: string): Promise<"auto" | "custom"> {
        const { result } = await this.request<{ value: "auto" | "custom" }>(
            token,
            `/zones/${zoneId}/settings/ssl_automatic_mode`,
        );
        return result.value;
    }

    async setSslAutomaticMode(token: string, zoneId: string, mode: "auto" | "custom"): Promise<void> {
        await this.request(token, `/zones/${zoneId}/settings/ssl_automatic_mode`, {
            method: "PATCH",
            body: JSON.stringify({ value: mode }),
        });
    }

    /** At most 100 hostnames a request, the limit of every plan. */
    async purgeHosts(token: string, zoneId: string, hosts: string[]): Promise<void> {
        await this.request(token, `/zones/${zoneId}/purge_cache`, {
            method: "POST",
            body: JSON.stringify({ hosts }),
        });
    }

    /** The ID of an account-level permission group, by its exact name. */
    async permissionGroupId(token: string, accountId: string, name: string): Promise<string> {
        const { result } = await this.request<{ id: string; name: string }[]>(
            token,
            `/accounts/${accountId}/tokens/permission_groups?${new URLSearchParams({ name })}`,
        );
        const group = result.find((candidate) => candidate.name === name);
        if (!group) throw new ServiceException(`Cloudflare has no permission group named ${name}.`);
        return group.id;
    }

    /** An account-owned API token; Cloudflare shows its `value` only in this answer. */
    async createAccountToken(
        token: string,
        accountId: string,
        input: { name: string; permissionGroupId: string; resources: Record<string, string> },
    ): Promise<{ id: string; value: string }> {
        const { result } = await this.request<{ id: string; value: string }>(token, `/accounts/${accountId}/tokens`, {
            method: "POST",
            body: JSON.stringify({
                name: input.name,
                policies: [
                    {
                        effect: "allow",
                        permission_groups: [{ id: input.permissionGroupId }],
                        resources: input.resources,
                    },
                ],
            }),
        });
        return { id: result.id, value: result.value };
    }

    /** The account's API tokens, by ID and name; never their values, which Cloudflare shows only at creation. */
    async accountTokens(token: string, accountId: string): Promise<{ id: string; name: string }[]> {
        const tokens = await this.list<{ id: string; name: string }>(token, `/accounts/${accountId}/tokens`);
        return tokens.map(({ id, name }) => ({ id, name }));
    }

    /** A token already gone counts as deleted. */
    async deleteAccountToken(token: string, accountId: string, tokenId: string): Promise<void> {
        try {
            await this.request(token, `/accounts/${accountId}/tokens/${tokenId}`, { method: "DELETE" });
        } catch (error) {
            if (!(error instanceof CloudflareApiError && error.status === 404)) throw error;
        }
    }

    /** Cloudflare's GraphQL Analytics API answers its own errors with HTTP 200 and an `errors` list. */
    async graphql<T>(token: string, query: string, variables: Record<string, unknown>): Promise<T> {
        // The body carries GraphQL's errors; response.ok is checked before the data is used
        const response = await fetch(`${BASE_URL}/graphql`, {
            method: "POST",
            headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
            body: JSON.stringify({ query, variables }),
            cache: "no-store",
            signal: AbortSignal.timeout(15_000),
        });
        const payload = (await response.json().catch(() => undefined)) as
            | { data?: T | null; errors?: { message?: string }[] | null }
            | undefined;
        const message = payload?.errors?.[0]?.message?.slice(0, 300);
        if (!response.ok || message || !payload?.data)
            throw new CloudflareApiError(response.status, undefined, message);
        return payload.data;
    }

    async createBucket(token: string, accountId: string, name: string): Promise<void> {
        await this.request(token, `/accounts/${accountId}/r2/buckets`, {
            method: "POST",
            body: JSON.stringify({ name }),
        });
    }

    /**
     * A pasted token's ID is its S3 access key. Tokens made on R2's page belong to the account, older ones to their
     * user.
     */
    async tokenId(token: string, accountId: string): Promise<string> {
        const verified =
            (await this.verify(token, `/accounts/${accountId}/tokens/verify`)) ??
            (await this.verify(token, "/user/tokens/verify"));
        if (!verified) {
            throw new ServiceException(
                "Cloudflare did not recognize that token. Paste the token value Cloudflare showed.",
            );
        }
        if (verified.status !== "active") throw new ServiceException("That token is not active in Cloudflare.");
        return verified.id;
    }

    private async verify(token: string, path: string) {
        try {
            return (await this.request<{ id: string; status: string }>(token, path)).result;
        } catch {
            return undefined;
        }
    }

    private async list<T>(token: string, path: string): Promise<T[]> {
        const items: T[] = [];
        const separator = path.includes("?") ? "&" : "?";
        for (let page = 1; ; page++) {
            const { result, result_info } = await this.request<T[]>(
                token,
                `${path}${separator}per_page=50&page=${page}`,
            );
            items.push(...result);
            if (page >= (result_info?.total_pages ?? 1)) return items;
        }
    }

    private async request<T>(token: string, path: string, init?: RequestInit): Promise<Envelope<T>> {
        // Cloudflare answers errors with its JSON envelope; the body is read for that message and response.ok is checked before the payload is used
        const response = await fetch(`${BASE_URL}${path}`, {
            ...init,
            headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json", ...init?.headers },
            cache: "no-store",
            signal: AbortSignal.timeout(15_000),
        });
        const payload = (await response.json().catch(() => undefined)) as Envelope<T> | undefined;
        if (!response.ok || !payload?.success) {
            const error = payload?.errors?.[0];
            throw new CloudflareApiError(response.status, error?.code, error?.message?.slice(0, 300));
        }
        return payload;
    }
}

const cloudflareApiAdapter = new CloudflareApiAdapter();
export default cloudflareApiAdapter;

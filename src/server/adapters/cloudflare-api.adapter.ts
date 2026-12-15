import { ServiceException } from "@/shared/model/service.exception.model";

const BASE_URL = "https://api.cloudflare.com/client/v4";

type CloudflareAccount = { id: string; name: string };
export type CloudflareZone = { id: string; name: string; account: CloudflareAccount };
export type CloudflareSslMode = "off" | "flexible" | "full" | "strict";

/** Cloudflare refused a request: `status` is its HTTP status, `code` its first error code. */
export class CloudflareApiError extends ServiceException {
    constructor(
        readonly status: number,
        readonly code: number | undefined,
        detail: string,
    ) {
        super(`Cloudflare request failed: ${detail}`);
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
            throw new CloudflareApiError(
                response.status,
                error?.code,
                error?.message?.slice(0, 300) ?? `HTTP ${response.status}`,
            );
        }
        return payload;
    }
}

const cloudflareApiAdapter = new CloudflareApiAdapter();
export default cloudflareApiAdapter;

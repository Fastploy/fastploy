import { isIP } from "node:net";
import { ServiceException } from "@/shared/model/service.exception.model";
import { mapConcurrent } from "@/shared/utils/concurrency.utils";
import { PlatformDomainConfigUtils } from "../domains/platform-domain-config.utils";

export type RecordType = "A" | "AAAA" | "TXT" | "CNAME";

type CloudflareDnsRecord = {
    id: string;
    name: string;
    type: RecordType;
    content: string;
    proxied?: boolean;
    ttl: number;
    comment?: string | null;
};

/** Well inside Cloudflare's API rate limit. */
const CONCURRENT_REQUESTS = 4;

type CloudflareEnvelope<T> = {
    success: boolean;
    errors?: { code?: number; message?: string }[];
    result: T;
    result_info?: { page: number; total_pages: number };
};

type CloudflareZoneAccess = { zoneId: string; zoneName: string; token: string; ttlSeconds: number };

async function platformZone(): Promise<CloudflareZoneAccess> {
    const config = await PlatformDomainConfigUtils.load();
    return {
        zoneId: config.cloudflareZoneId,
        zoneName: config.name,
        token: config.cloudflareApiToken,
        ttlSeconds: config.ttlSeconds,
    };
}

class CloudflareDnsAdapter {
    private readonly baseUrl = "https://api.cloudflare.com/client/v4";

    constructor(private readonly zone: () => Promise<CloudflareZoneAccess> = platformZone) {}

    /**
     * `comment` groups a Compute's or Domain's records for removal together. A change to `proxied` alone updates the
     * record in place, so the name never stops resolving.
     */
    async syncRecords(type: RecordType, name: string, values: string[], comment: string, proxied = false) {
        const config = await this.requiredConfig();
        const recordName = this.recordName(name, config.zoneName);
        const wanted = new Set(values.map((value) => this.assertContent(type, value)));
        const existing = await this.findRecords({ type, name: recordName });
        const changes: Promise<void>[] = [];
        for (const record of existing) {
            const value = this.value(type, record.content);
            // A TXT record written before Fastploy quoted them is written again, quoted.
            if (!wanted.has(value) || record.comment !== comment || record.content !== this.content(type, value)) {
                changes.push(this.deleteRecord(record.id));
                continue;
            }
            wanted.delete(value);
            if ((record.proxied ?? false) !== proxied) changes.push(this.updateProxied(record.id, proxied));
        }
        // Stale records go first: Cloudflare refuses a CNAME next to another record at the same name.
        await Promise.all(changes);
        await Promise.all(
            [...wanted].map((value) =>
                this.request<CloudflareDnsRecord>(`/zones/${config.zoneId}/dns_records`, {
                    method: "POST",
                    body: JSON.stringify({
                        type,
                        name: recordName,
                        content: this.content(type, value),
                        ttl: config.ttlSeconds,
                        proxied,
                        comment,
                    }),
                }),
            ),
        );
    }

    async recordValues(type: RecordType, name: string): Promise<string[]> {
        const config = await this.requiredConfig();
        const records = await this.findRecords({ type, name: this.recordName(name, config.zoneName) });
        return records.map(({ content }) => this.value(type, content));
    }

    /** One per record at the name, empty for a record without a comment. */
    async commentsAt(name: string): Promise<string[]> {
        const config = await this.requiredConfig();
        const records = await this.findRecords({ name: this.recordName(name, config.zoneName) });
        return records.map(({ comment }) => comment ?? "");
    }

    /** Changes existing A records only; creates none. */
    async setProxied(name: string, proxied: boolean): Promise<void> {
        const config = await this.requiredConfig();
        const records = await this.findRecords({ type: "A", name: this.recordName(name, config.zoneName) });
        await Promise.all(
            records
                .filter((record) => (record.proxied ?? false) !== proxied)
                .map((record) => this.updateProxied(record.id, proxied)),
        );
    }

    async deleteRecords(name: string, types: RecordType[] = ["A", "TXT", "CNAME"]): Promise<void> {
        const config = await this.requiredConfig();
        const recordName = this.recordName(name, config.zoneName);
        await Promise.all(
            types.map(async (type) => this.deleteAll(await this.findRecords({ type, name: recordName }))),
        );
    }

    async deleteRecordsByComment(comment: string, keep: ReadonlySet<string> = new Set()): Promise<void> {
        await Promise.all(
            (["A", "TXT", "CNAME"] as const).map(async (type) => {
                const records = await this.findRecords({ type, "comment.exact": comment });
                await this.deleteAll(records.filter(({ name }) => !keep.has(`${type} ${name}`)));
            }),
        );
    }

    private async deleteAll(records: readonly { id: string }[]): Promise<void> {
        await mapConcurrent(records, CONCURRENT_REQUESTS, ({ id }) => this.deleteRecord(id));
    }

    private assertContent(type: RecordType, value: string): string {
        const content = value.trim();
        if (type === "A" && isIP(content) !== 4) throw new ServiceException("A records need an IPv4 address.");
        if (type === "AAAA") throw new ServiceException("Fastploy does not write AAAA records.");
        if (!content) throw new ServiceException("DNS records need a value.");
        return type === "CNAME" ? content.toLowerCase().replace(/\.$/, "") : content;
    }

    /**
     * Cloudflare stores TXT content in presentation format and flags values without quotes. Quoting a
     * single value without spaces or quotes does not change what resolvers return.
     */
    private content(type: RecordType, value: string): string {
        return type === "TXT" ? `"${value}"` : value;
    }

    private value(type: RecordType, content: string): string {
        return type === "TXT" && content.length >= 2 && content.startsWith('"') && content.endsWith('"')
            ? content.slice(1, -1)
            : content;
    }

    private async updateProxied(recordId: string, proxied: boolean): Promise<void> {
        const config = await this.requiredConfig();
        await this.request<CloudflareDnsRecord>(`/zones/${config.zoneId}/dns_records/${recordId}`, {
            method: "PATCH",
            body: JSON.stringify({ proxied }),
        });
    }

    private async deleteRecord(recordId: string): Promise<void> {
        const config = await this.requiredConfig();
        try {
            await this.request<{ id: string }>(`/zones/${config.zoneId}/dns_records/${recordId}`, {
                method: "DELETE",
            });
        } catch (error) {
            if (!(error instanceof CloudflareRecordNotFoundError)) throw error;
        }
    }

    private async findRecords(filter: Record<string, string>): Promise<CloudflareDnsRecord[]> {
        const config = await this.requiredConfig();
        const records: CloudflareDnsRecord[] = [];
        for (let page = 1; ; page++) {
            const params = new URLSearchParams({ per_page: "100", page: String(page), ...filter });
            const { result, result_info } = await this.request<CloudflareDnsRecord[]>(
                `/zones/${config.zoneId}/dns_records?${params}`,
            );
            records.push(...result);
            if (page >= (result_info?.total_pages ?? 1)) return records;
        }
    }

    private async requiredConfig() {
        return this.zone();
    }

    private recordName(name: string, zoneName: string): string {
        const normalized = name.trim().toLowerCase().replace(/\.$/, "");
        if (normalized !== zoneName && !normalized.endsWith(`.${zoneName}`)) {
            throw new ServiceException(`DNS records must stay inside ${zoneName}.`);
        }
        return normalized;
    }

    private async request<T>(path: string, init?: RequestInit): Promise<CloudflareEnvelope<T>> {
        const config = await this.requiredConfig();
        const response = await fetch(`${this.baseUrl}${path}`, {
            ...init,
            headers: {
                Authorization: `Bearer ${config.token}`,
                "Content-Type": "application/json",
                ...init?.headers,
            },
            cache: "no-store",
            signal: AbortSignal.timeout(15_000),
        });
        let payload: CloudflareEnvelope<T> | undefined;
        try {
            payload = (await response.json()) as CloudflareEnvelope<T>;
        } catch {
            throw requestFailed(response.status, `Cloudflare DNS request failed with HTTP ${response.status}.`);
        }
        if (!response.ok || !payload.success) {
            const firstError = payload.errors?.[0];
            if (response.status === 404 || firstError?.code === 81044) throw new CloudflareRecordNotFoundError();
            const detail = firstError?.message?.slice(0, 300) ?? `HTTP ${response.status}`;
            throw requestFailed(response.status, `Cloudflare DNS request failed: ${detail}`);
        }
        return payload;
    }
}

class CloudflareRecordNotFoundError extends Error {}

/** Cloudflare was busy or failing on its side (429 or 5xx): the same request usually works a little later. */
export class CloudflareUnavailableException extends ServiceException {}

function requestFailed(status: number, message: string) {
    return status === 429 || status >= 500
        ? new CloudflareUnavailableException(message)
        : new ServiceException(message);
}

const cloudflareDnsAdapter = new CloudflareDnsAdapter();

export { CloudflareDnsAdapter };
export default cloudflareDnsAdapter;

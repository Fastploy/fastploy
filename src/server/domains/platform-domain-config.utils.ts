import { readFile, stat } from "node:fs/promises";
import * as z from "zod";
import { hostnameZodModel } from "@/shared/model/app-domain.model";

const configSchema = z.object({
    name: hostnameZodModel,
    cloudflareZoneId: z
        .string()
        .trim()
        .regex(/^[a-f0-9]{32}$/i, "Cloudflare Zone ID must be 32 hexadecimal characters."),
    cloudflareApiTokenFile: z.string().trim().min(1),
    ttlSeconds: z.coerce.number().int().min(60).max(86_400).default(60),
});

type PlatformDomainConfig = z.infer<typeof configSchema> & { cloudflareApiToken: string };

/** Fastploy runs one hosted platform, so this is always configured; the server refuses to start without it. */
export const PlatformDomainConfigUtils = {
    name(): string {
        const value = process.env.FP_PLATFORM_DOMAIN?.trim();
        if (!value) throw new Error("FP_PLATFORM_DOMAIN is not set.");
        return hostnameZodModel.parse(value);
    },

    async load(): Promise<PlatformDomainConfig> {
        const parsed = configSchema.parse({
            name: this.name(),
            cloudflareZoneId: process.env.FP_CLOUDFLARE_ZONE_ID,
            cloudflareApiTokenFile: process.env.FP_CLOUDFLARE_DNS_API_TOKEN_FILE,
            ttlSeconds: process.env.FP_PLATFORM_DNS_TTL_SECONDS ?? 60,
        });
        const tokenFileStat = await stat(parsed.cloudflareApiTokenFile);
        if ((tokenFileStat.mode & 0o077) !== 0) {
            throw new Error("Cloudflare DNS API token file must not be readable or writable by group or other users.");
        }
        // `parsed` is the operator's environment configuration read at startup, not request data
        const cloudflareApiToken = (await readFile(parsed.cloudflareApiTokenFile, "utf8")).trim();
        if (cloudflareApiToken.length < 20) throw new Error("Cloudflare DNS API token file is empty or invalid.");
        return { ...parsed, cloudflareApiToken };
    },

    /**
     * Development starts without one, for UI and API work without Cloudflare, and returns a notice naming what is
     * unavailable; a domain a developer did set is checked as strictly as in production.
     */
    async checkAtStartup({ production }: { production: boolean }): Promise<string | undefined> {
        if (!production && !process.env.FP_PLATFORM_DOMAIN?.trim()) {
            return "FP_PLATFORM_DOMAIN is not set: generated domains, certificates and DNS records are unavailable in this development server.";
        }
        try {
            await this.load();
        } catch (error) {
            const detail = error instanceof Error ? error.message : String(error);
            throw new Error(
                `Platform domain configuration is invalid. Set FP_PLATFORM_DOMAIN, FP_CLOUDFLARE_ZONE_ID and FP_CLOUDFLARE_DNS_API_TOKEN_FILE. ${detail}`,
            );
        }
        return undefined;
    },
};

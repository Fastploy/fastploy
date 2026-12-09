import { readFile, stat } from "node:fs/promises";

vi.mock("node:fs/promises", async (importOriginal) => ({
    ...(await importOriginal<typeof import("node:fs/promises")>()),
    readFile: vi.fn(),
    stat: vi.fn(),
}));

import { PlatformDomainConfigUtils } from "./platform-domain-config.utils";

const platformEnvKeys = [
    "FP_PLATFORM_DOMAIN",
    "FP_CLOUDFLARE_ZONE_ID",
    "FP_CLOUDFLARE_DNS_API_TOKEN_FILE",
    "FP_PLATFORM_DNS_TTL_SECONDS",
] as const;

describe("PlatformDomainConfigUtils", () => {
    beforeEach(() => {
        vi.clearAllMocks();
        for (const key of platformEnvKeys) delete process.env[key];
    });

    it("refuses to run without a platform domain", async () => {
        await expect(PlatformDomainConfigUtils.load()).rejects.toThrow("FP_PLATFORM_DOMAIN is not set.");
        expect(() => PlatformDomainConfigUtils.name()).toThrow("FP_PLATFORM_DOMAIN is not set.");
        expect(readFile).not.toHaveBeenCalled();
    });

    it("loads a zone-scoped secret from a file and normalizes the platform domain", async () => {
        process.env.FP_PLATFORM_DOMAIN = "Fastploy.App.";
        process.env.FP_CLOUDFLARE_ZONE_ID = "a".repeat(32);
        process.env.FP_CLOUDFLARE_DNS_API_TOKEN_FILE = "/run/secrets/cloudflare-dns-token";
        process.env.FP_PLATFORM_DNS_TTL_SECONDS = "120";
        vi.mocked(readFile).mockResolvedValue("  secure-zone-token-value  ");
        vi.mocked(stat).mockResolvedValue({ mode: 0o100600 } as Awaited<ReturnType<typeof stat>>);

        await expect(PlatformDomainConfigUtils.load()).resolves.toEqual({
            name: "fastploy.app",
            cloudflareZoneId: "a".repeat(32),
            cloudflareApiTokenFile: "/run/secrets/cloudflare-dns-token",
            cloudflareApiToken: "secure-zone-token-value",
            ttlSeconds: 120,
        });
    });

    it("fails closed when a partial platform domain configuration is present", async () => {
        process.env.FP_PLATFORM_DOMAIN = "fastploy.app";
        await expect(PlatformDomainConfigUtils.load()).rejects.toThrow();
    });

    it("rejects a token file exposed to other OS users", async () => {
        process.env.FP_PLATFORM_DOMAIN = "fastploy.app";
        process.env.FP_CLOUDFLARE_ZONE_ID = "a".repeat(32);
        process.env.FP_CLOUDFLARE_DNS_API_TOKEN_FILE = "/run/secrets/cloudflare-dns-token";
        vi.mocked(stat).mockResolvedValue({ mode: 0o100644 } as Awaited<ReturnType<typeof stat>>);

        await expect(PlatformDomainConfigUtils.load()).rejects.toThrow("must not be readable or writable");
        expect(readFile).not.toHaveBeenCalled();
    });

    describe("startup check", () => {
        it("lets development start without a platform domain and names what is unavailable", async () => {
            const notice = await PlatformDomainConfigUtils.checkAtStartup({ production: false });

            expect(notice).toContain("FP_PLATFORM_DOMAIN is not set");
            expect(notice).toContain("generated domains");
            expect(stat).not.toHaveBeenCalled();
        });

        it("refuses to start production without a platform domain", async () => {
            await expect(PlatformDomainConfigUtils.checkAtStartup({ production: true })).rejects.toThrow(
                "Platform domain configuration is invalid. Set FP_PLATFORM_DOMAIN, FP_CLOUDFLARE_ZONE_ID and FP_CLOUDFLARE_DNS_API_TOKEN_FILE. FP_PLATFORM_DOMAIN is not set.",
            );
        });

        it("checks a platform domain a developer configured as strictly as production", async () => {
            process.env.FP_PLATFORM_DOMAIN = "fastploy.app";

            await expect(PlatformDomainConfigUtils.checkAtStartup({ production: false })).rejects.toThrow(
                "Platform domain configuration is invalid.",
            );
        });

        it("reports nothing once the platform domain loads", async () => {
            process.env.FP_PLATFORM_DOMAIN = "fastploy.app";
            process.env.FP_CLOUDFLARE_ZONE_ID = "a".repeat(32);
            process.env.FP_CLOUDFLARE_DNS_API_TOKEN_FILE = "/run/secrets/cloudflare-dns-token";
            vi.mocked(readFile).mockResolvedValue("secure-zone-token-value");
            vi.mocked(stat).mockResolvedValue({ mode: 0o100600 } as Awaited<ReturnType<typeof stat>>);

            await expect(PlatformDomainConfigUtils.checkAtStartup({ production: false })).resolves.toBeUndefined();
        });
    });
});

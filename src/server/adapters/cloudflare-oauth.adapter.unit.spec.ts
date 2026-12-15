import { createHash } from "node:crypto";
import cloudflareOAuthAdapter, { CLOUDFLARE_SCOPES, CloudflareGrantRevokedError } from "./cloudflare-oauth.adapter";

function reply(body: unknown, status = 200) {
    return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
}

describe("CloudflareOAuthAdapter", () => {
    beforeEach(() => {
        vi.stubEnv("FP_CLOUDFLARE_OAUTH_CLIENT_ID", "client-1");
        vi.stubEnv("FP_CLOUDFLARE_OAUTH_CLIENT_SECRET", "secret-1");
    });
    afterEach(() => {
        vi.unstubAllEnvs();
        vi.restoreAllMocks();
    });

    it("is configured only with both the client ID and the secret", () => {
        expect(cloudflareOAuthAdapter.isConfigured()).toBe(true);
        vi.stubEnv("FP_CLOUDFLARE_OAUTH_CLIENT_SECRET", "");
        expect(cloudflareOAuthAdapter.isConfigured()).toBe(false);
        expect(() =>
            cloudflareOAuthAdapter.authorizeUrl({ state: "s", challenge: "c", redirectUri: "https://x" }),
        ).not.toThrow();
        vi.stubEnv("FP_CLOUDFLARE_OAUTH_CLIENT_ID", "");
        expect(() =>
            cloudflareOAuthAdapter.authorizeUrl({ state: "s", challenge: "c", redirectUri: "https://x" }),
        ).toThrow("not configured");
    });

    it("sends the user to consent with PKCE and every scope, including a refresh token", () => {
        const { verifier, challenge } = cloudflareOAuthAdapter.pkce();
        expect(challenge).toBe(createHash("sha256").update(verifier).digest("base64url"));
        const url = new URL(
            cloudflareOAuthAdapter.authorizeUrl({
                state: "state-1",
                challenge,
                redirectUri: "https://app.test/api/integrations/cloudflare/callback",
            }),
        );
        expect(url.origin + url.pathname).toBe("https://dash.cloudflare.com/oauth2/auth");
        expect(Object.fromEntries(url.searchParams)).toEqual({
            response_type: "code",
            client_id: "client-1",
            redirect_uri: "https://app.test/api/integrations/cloudflare/callback",
            scope: CLOUDFLARE_SCOPES.join(" "),
            state: "state-1",
            code_challenge: challenge,
            code_challenge_method: "S256",
        });
        expect(CLOUDFLARE_SCOPES).toContain("offline_access");
        // The optional scopes are asked for too; the consent page lets the person decline each.
        expect(url.searchParams.get("scope")?.split(" ")).toEqual(
            expect.arrayContaining([
                "zone-settings.read",
                "zone-settings.write",
                "analytics.read",
                "cache.purge",
                "account-api-tokens.write",
            ]),
        );
    });

    it("exchanges a code with the client secret and reads the granted scopes", async () => {
        const fetch = vi.spyOn(globalThis, "fetch").mockResolvedValue(
            reply({
                access_token: "access",
                refresh_token: "refresh",
                expires_in: 600,
                scope: "dns.read dns.write",
            }),
        );
        const before = Date.now();
        const tokens = await cloudflareOAuthAdapter.exchangeCode({
            code: "c",
            verifier: "v",
            redirectUri: "https://r",
        });
        expect(tokens).toMatchObject({
            accessToken: "access",
            refreshToken: "refresh",
            scopes: ["dns.read", "dns.write"],
        });
        expect(tokens.expiresAt.getTime()).toBeGreaterThanOrEqual(before + 600_000);
        const [url, init] = fetch.mock.calls[0];
        expect(url).toBe("https://dash.cloudflare.com/oauth2/token");
        expect(new Headers(init?.headers).get("Authorization")).toBe(
            `Basic ${Buffer.from("client-1:secret-1").toString("base64")}`,
        );
        expect(Object.fromEntries(new URLSearchParams(String(init?.body)))).toEqual({
            grant_type: "authorization_code",
            code: "c",
            code_verifier: "v",
            redirect_uri: "https://r",
        });
    });

    it("keeps the refresh token when Cloudflare does not rotate it, and reports a revoked grant", async () => {
        const fetch = vi.spyOn(globalThis, "fetch");
        fetch.mockResolvedValueOnce(reply({ access_token: "new-access" }));
        await expect(cloudflareOAuthAdapter.refresh("refresh-1")).resolves.toMatchObject({
            accessToken: "new-access",
            refreshToken: "refresh-1",
            scopes: [],
        });
        fetch.mockResolvedValueOnce(reply({ error: "invalid_grant" }, 400));
        await expect(cloudflareOAuthAdapter.refresh("refresh-1")).rejects.toBeInstanceOf(CloudflareGrantRevokedError);
        fetch.mockResolvedValueOnce(reply({ error: "invalid_grant" }, 400));
        await expect(
            cloudflareOAuthAdapter.exchangeCode({ code: "c", verifier: "v", redirectUri: "https://r" }),
        ).rejects.toThrow("Cloudflare sign-in failed (invalid_grant)");
        fetch.mockResolvedValueOnce(reply({ token_type: "bearer" }));
        await expect(cloudflareOAuthAdapter.refresh("")).rejects.toThrow("did not return the tokens");
    });

    it("revokes the refresh token and reports a refusal", async () => {
        const fetch = vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(new Response(null, { status: 200 }));
        await cloudflareOAuthAdapter.revoke("refresh-1");
        expect(fetch.mock.calls[0][0]).toBe("https://dash.cloudflare.com/oauth2/revoke");
        expect(Object.fromEntries(new URLSearchParams(String(fetch.mock.calls[0][1]?.body)))).toEqual({
            token: "refresh-1",
            token_type_hint: "refresh_token",
        });
        fetch.mockResolvedValueOnce(new Response(null, { status: 503 }));
        await expect(cloudflareOAuthAdapter.revoke("refresh-1")).rejects.toThrow("HTTP 503");
    });
});

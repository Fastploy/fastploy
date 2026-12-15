import { createHash, randomBytes } from "node:crypto";
import { CLOUDFLARE_OPTIONAL_SCOPES } from "@/shared/model/cloudflare.model";
import { ServiceException } from "@/shared/model/service.exception.model";
import { readSecret } from "../config/platform-config";

const AUTHORIZE_URL = "https://dash.cloudflare.com/oauth2/auth";
const TOKEN_URL = "https://dash.cloudflare.com/oauth2/token";
const REVOKE_URL = "https://dash.cloudflare.com/oauth2/revoke";

/**
 * What a connection may do: find zones and write their DNS records, create R2 buckets, and list the accounts it
 * reaches. The scopes of `CLOUDFLARE_OPTIONAL_SCOPES` may be declined on Cloudflare's consent page; the scopes a grant
 * holds decide which features a connection offers. `offline_access` asks for a refresh token.
 */
export const CLOUDFLARE_SCOPES = [
    "zone.read",
    "dns.read",
    "dns.write",
    "workers-r2.read",
    "workers-r2.write",
    "account-settings.read",
    "offline_access",
    ...CLOUDFLARE_OPTIONAL_SCOPES,
];

export type CloudflareTokens = { accessToken: string; refreshToken: string; expiresAt: Date; scopes: string[] };

/** Cloudflare refused a refresh token: the grant was revoked, or the token was already used. */
export class CloudflareGrantRevokedError extends ServiceException {
    constructor() {
        super("Cloudflare no longer accepts this connection. Connect Cloudflare again.");
        this.name = CloudflareGrantRevokedError.name;
    }
}

class CloudflareOAuthAdapter {
    isConfigured(): boolean {
        return Boolean(this.clientId() && readSecret("FP_CLOUDFLARE_OAUTH_CLIENT_SECRET"));
    }

    pkce(): { verifier: string; challenge: string } {
        const verifier = randomBytes(32).toString("base64url");
        return { verifier, challenge: createHash("sha256").update(verifier).digest("base64url") };
    }

    authorizeUrl(input: { state: string; challenge: string; redirectUri: string }): string {
        const query = new URLSearchParams({
            response_type: "code",
            client_id: this.requiredClientId(),
            redirect_uri: input.redirectUri,
            scope: CLOUDFLARE_SCOPES.join(" "),
            state: input.state,
            code_challenge: input.challenge,
            code_challenge_method: "S256",
        });
        return `${AUTHORIZE_URL}?${query}`;
    }

    async exchangeCode(input: { code: string; verifier: string; redirectUri: string }): Promise<CloudflareTokens> {
        return this.token({
            grant_type: "authorization_code",
            code: input.code,
            code_verifier: input.verifier,
            redirect_uri: input.redirectUri,
        });
    }

    async refresh(refreshToken: string): Promise<CloudflareTokens> {
        return this.token({ grant_type: "refresh_token", refresh_token: refreshToken }, refreshToken);
    }

    /** Revoking the refresh token revokes its access tokens too. */
    async revoke(refreshToken: string): Promise<void> {
        const response = await fetch(REVOKE_URL, {
            method: "POST",
            headers: this.headers(),
            body: new URLSearchParams({ token: refreshToken, token_type_hint: "refresh_token" }),
            signal: AbortSignal.timeout(10_000),
        });
        if (!response.ok)
            throw new ServiceException(`Cloudflare did not revoke the connection (HTTP ${response.status}).`);
    }

    private async token(body: Record<string, string>, previousRefreshToken?: string): Promise<CloudflareTokens> {
        // The OAuth error body names invalid_grant; it is read for that and response.ok is checked before any token is used
        const response = await fetch(TOKEN_URL, {
            method: "POST",
            headers: this.headers(),
            body: new URLSearchParams(body),
            cache: "no-store",
            signal: AbortSignal.timeout(15_000),
        });
        const payload = (await response.json().catch(() => ({}))) as Record<string, unknown>;
        if (!response.ok) {
            if (payload.error === "invalid_grant" && body.grant_type === "refresh_token") {
                throw new CloudflareGrantRevokedError();
            }
            throw new ServiceException(`Cloudflare sign-in failed (${String(payload.error ?? response.status)}).`);
        }
        const accessToken = typeof payload.access_token === "string" ? payload.access_token : "";
        // Cloudflare may rotate the refresh token; when it does not, the previous one stays valid.
        const refreshToken = typeof payload.refresh_token === "string" ? payload.refresh_token : previousRefreshToken;
        if (!accessToken || !refreshToken) {
            throw new ServiceException(
                "Cloudflare did not return the tokens Fastploy needs. Connect Cloudflare again.",
            );
        }
        const expiresIn = typeof payload.expires_in === "number" ? payload.expires_in : 3600;
        return {
            accessToken,
            refreshToken,
            expiresAt: new Date(Date.now() + expiresIn * 1000),
            scopes: typeof payload.scope === "string" ? payload.scope.split(" ").filter(Boolean) : [],
        };
    }

    private headers() {
        const credentials = `${encodeURIComponent(this.requiredClientId())}:${encodeURIComponent(this.requiredSecret())}`;
        return {
            Authorization: `Basic ${Buffer.from(credentials).toString("base64")}`,
            "Content-Type": "application/x-www-form-urlencoded",
            Accept: "application/json",
        };
    }

    private clientId() {
        return process.env.FP_CLOUDFLARE_OAUTH_CLIENT_ID?.trim() ?? "";
    }

    private requiredClientId() {
        const clientId = this.clientId();
        if (!clientId) throw new ServiceException("The Cloudflare connection is not configured on this platform.");
        return clientId;
    }

    private requiredSecret() {
        const secret = readSecret("FP_CLOUDFLARE_OAUTH_CLIENT_SECRET");
        if (!secret) throw new ServiceException("The Cloudflare connection is not configured on this platform.");
        return secret;
    }
}

const cloudflareOAuthAdapter = new CloudflareOAuthAdapter();
export default cloudflareOAuthAdapter;

import * as z from "zod";
import { zeeliVaultOrigin } from "@/server/config/platform-config";
import tokenIssuerService from "@/server/platform/token-issuer.service";
import { ServiceException } from "@/shared/model/service.exception.model";

type ZeeliVaultErrorCode =
    | "link_not_found"
    | "installation_not_found"
    | "invalid_token"
    | "version_unavailable"
    | "missing_keys"
    | "rate_limited"
    | "unreachable"
    | "failed";

/** Messages never contain values or tokens; `missing_keys` carries Vault's own message. */
export class ZeeliVaultError extends ServiceException {
    constructor(
        readonly code: ZeeliVaultErrorCode,
        message: string,
        readonly retryAfterSeconds?: number,
    ) {
        super(message);
        this.name = ZeeliVaultError.name;
    }
}

type ZeeliVaultEnvironmentScope = {
    organizationId: string;
    projectId: string;
    environmentId: string;
};

export type ZeeliVaultLinkScope = ZeeliVaultEnvironmentScope & { vaultLinkId: string };

export type ZeeliVaultInstallationScope = { organizationId: string; vaultInstallationId: string };

const named = z.object({ id: z.string().min(1), name: z.string() });
const exchangeResponse = z.object({
    token: z.string().min(1),
    expiresAt: z.iso.datetime({ offset: true }),
    organization: named,
    project: named,
    environment: named,
});
const stateResponse = z.object({
    version: z.number().int().nonnegative(),
    updatedAt: z.string(),
    keys: z.array(z.string()),
});
const valuesResponse = z.object({
    values: z.array(z.object({ name: z.string(), value: z.string() })),
    version: z.number().int().nonnegative(),
});
const errorResponse = z.object({ error: z.string().optional(), code: z.string().optional() });
const catalogResponse = z.object({
    organization: z.object({ id: z.string().min(1), name: z.string().nullable() }),
    selection: z.enum(["all", "selected"]),
    projects: z.array(named.extend({ environments: z.array(named) })),
});
const installedLinkResponse = z.object({
    linkId: z.string().min(1),
    organization: named,
    project: named,
    environment: named,
});

type ZeeliVaultExchange = z.infer<typeof exchangeResponse>;
type ZeeliVaultState = z.infer<typeof stateResponse>;
export type ZeeliVaultCatalog = z.infer<typeof catalogResponse>;

type RequestOptions = {
    method?: "GET" | "POST" | "DELETE";
    token?: string;
    body?: unknown;
    /** A 400 answer lists keys that have no value yet, in Vault's own words. */
    missingKeys?: boolean;
};

const REQUEST_TIMEOUT_MS = 10_000;
const TOKEN_REFRESH_MARGIN_MS = 60_000;
const READ_TOKEN_LIFETIME_SECONDS = 300;
const LINK_REQUEST_LIFETIME_SECONDS = 600;
const INSTALLATION_TOKEN_LIFETIME_SECONDS = 120;
const DEFAULT_RETRY_AFTER_SECONDS = 60;
const MAX_RETRY_AFTER_SECONDS = 3600;
const DROPS_TOKEN: ZeeliVaultErrorCode[] = ["link_not_found", "invalid_token"];
const CODED_FAILURES = new Map<string, [ZeeliVaultErrorCode, string]>([
    ["link_not_found", ["link_not_found", "Zeeli Vault no longer has this link. Connect Zeeli Vault again."]],
    [
        "installation_not_found",
        ["installation_not_found", "Zeeli Vault no longer has this installation. Connect Zeeli Vault again."],
    ],
    ["invalid_token", ["invalid_token", "Zeeli Vault did not accept Fastploy's identity token."]],
    ["version_unavailable", ["version_unavailable", "Zeeli Vault no longer keeps this version of the variables."]],
]);

/** Per process and per module copy: a token only caches an exchange, and a backoff only spares Vault some requests. */
const client: { tokens: Map<string, ZeeliVaultExchange>; blockedUntil: number } = {
    tokens: new Map(),
    blockedUntil: 0,
};

/**
 * Fastploy signs a short-lived token for the Environment and exchanges it for a ten-minute read-only Vault token. Vault
 * stays the only copy of the values.
 */
class ZeeliVaultAdapter {
    forgetTokens() {
        client.tokens.clear();
        client.blockedUntil = 0;
    }

    async connectUrl(
        scope: ZeeliVaultEnvironmentScope & {
            organizationName: string;
            projectName: string;
            environmentName: string;
            requestedBy: string;
            state: string;
        },
    ) {
        const request = await this.sign(scope, "vault-link", LINK_REQUEST_LIFETIME_SECONDS, {
            organization_name: scope.organizationName,
            project_name: scope.projectName,
            environment_name: scope.environmentName,
            requested_by: scope.requestedBy,
            return_url: `${tokenIssuerService.issuer()}/api/integrations/zeeli-vault/callback`,
            state: scope.state,
        });
        const url = new URL("/connect/fastploy", zeeliVaultOrigin());
        url.searchParams.set("request", request);
        return url.toString();
    }

    async installUrl(scope: { organizationId: string; organizationName: string; requestedBy: string; state: string }) {
        const request = await this.signOrganization(
            scope.organizationId,
            "vault-install",
            LINK_REQUEST_LIFETIME_SECONDS,
            {
                organization_name: scope.organizationName,
                requested_by: scope.requestedBy,
                return_url: `${tokenIssuerService.issuer()}/api/integrations/zeeli-vault/installed`,
                state: scope.state,
            },
        );
        const url = new URL("/connect/fastploy", zeeliVaultOrigin());
        url.searchParams.set("install", request);
        return url.toString();
    }

    async catalog(scope: ZeeliVaultInstallationScope): Promise<ZeeliVaultCatalog> {
        return this.request(installationPath(scope, "catalog"), catalogResponse, {
            method: "POST",
            body: { token: await this.installationToken(scope) },
        });
    }

    /** No browser: the installation was the consent. */
    async linkThroughInstallation(
        scope: ZeeliVaultInstallationScope,
        link: {
            vaultProjectId: string;
            vaultEnvironmentId: string;
            fastploy: {
                projectId: string;
                projectName: string;
                environmentId: string;
                environmentName: string;
                requestedBy: string;
            };
        },
    ) {
        return this.request(installationPath(scope, "links"), installedLinkResponse, {
            method: "POST",
            body: {
                token: await this.installationToken(scope),
                projectId: link.vaultProjectId,
                environmentId: link.vaultEnvironmentId,
                fastploy: link.fastploy,
            },
        });
    }

    /** Vault removes every link the installation made. */
    async removeInstallation(scope: ZeeliVaultInstallationScope): Promise<void> {
        await this.request(installationPath(scope, "remove"), null, {
            method: "POST",
            body: { token: await this.installationToken(scope) },
        });
    }

    private installationToken(scope: ZeeliVaultInstallationScope) {
        return this.signOrganization(
            scope.organizationId,
            "vault-installation",
            INSTALLATION_TOKEN_LIFETIME_SECONDS,
            {},
        );
    }

    private signOrganization(
        organizationId: string,
        purpose: "vault-install" | "vault-installation",
        lifetimeSeconds: number,
        claims: Record<string, string>,
    ) {
        return tokenIssuerService.sign(
            {
                ...claims,
                aud: zeeliVaultOrigin(),
                sub: `fastploy:organization:${organizationId}`,
                organization_id: organizationId,
                purpose,
            },
            lifetimeSeconds,
        );
    }

    /**
     * Reused until shortly before it expires: each exchange creates a Vault token that counts against Vault's limits.
     */
    async exchange(scope: ZeeliVaultLinkScope): Promise<ZeeliVaultExchange> {
        const cached = client.tokens.get(scope.vaultLinkId);
        if (cached && Date.parse(cached.expiresAt) - TOKEN_REFRESH_MARGIN_MS > Date.now()) return cached;
        const token = await this.sign(scope, "vault-read", READ_TOKEN_LIFETIME_SECONDS, {});
        const exchange = await this.request("/api/fastploy/exchange", exchangeResponse, {
            method: "POST",
            body: { linkId: scope.vaultLinkId, token },
        });
        client.tokens.set(scope.vaultLinkId, exchange);
        return exchange;
    }

    async state(scope: ZeeliVaultLinkScope): Promise<ZeeliVaultState> {
        return this.read(scope, (exchange) =>
            this.request(`${environmentPath(exchange)}/state`, stateResponse, { token: exchange.token }),
        );
    }

    /** A named key without a value fails with `missing_keys`; a pruned version with `version_unavailable`. */
    async values(scope: ZeeliVaultLinkScope, options: { names?: string[]; version?: number } = {}) {
        return this.read(scope, (exchange) =>
            this.request(`${environmentPath(exchange)}/values`, valuesResponse, {
                method: "POST",
                token: exchange.token,
                body: options,
                missingKeys: true,
            }),
        );
    }

    /** Uses a freshly exchanged token of the link's own identity. */
    async deleteLink(scope: ZeeliVaultLinkScope): Promise<void> {
        client.tokens.delete(scope.vaultLinkId);
        const { token } = await this.exchange(scope);
        client.tokens.delete(scope.vaultLinkId);
        await this.request(`/api/fastploy/links/${encodeURIComponent(scope.vaultLinkId)}`, null, {
            method: "DELETE",
            token,
        });
    }

    private async read<T>(scope: ZeeliVaultLinkScope, call: (exchange: ZeeliVaultExchange) => Promise<T>) {
        try {
            return await call(await this.exchange(scope));
        } catch (error) {
            if (error instanceof ZeeliVaultError && DROPS_TOKEN.includes(error.code)) {
                client.tokens.delete(scope.vaultLinkId);
            }
            throw error;
        }
    }

    private sign(
        scope: ZeeliVaultEnvironmentScope,
        purpose: "vault-read" | "vault-link",
        lifetimeSeconds: number,
        claims: Record<string, string>,
    ) {
        const { organizationId, projectId, environmentId } = scope;
        return tokenIssuerService.sign(
            {
                ...claims,
                aud: zeeliVaultOrigin(),
                sub: `fastploy:organization:${organizationId}:project:${projectId}:environment:${environmentId}`,
                organization_id: organizationId,
                project_id: projectId,
                environment_id: environmentId,
                purpose,
            },
            lifetimeSeconds,
        );
    }

    private async request<T>(path: string, schema: z.ZodType<T> | null, options: RequestOptions): Promise<T> {
        const waitSeconds = Math.ceil((client.blockedUntil - Date.now()) / 1000);
        if (waitSeconds > 0) throw rateLimited(waitSeconds);
        const response = await fetch(new URL(path, zeeliVaultOrigin()), {
            method: options.method ?? "GET",
            redirect: "manual",
            signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
            headers: {
                Accept: "application/json",
                ...(options.body === undefined ? {} : { "Content-Type": "application/json" }),
                ...(options.token ? { Authorization: `Bearer ${options.token}` } : {}),
            },
            body: options.body === undefined ? undefined : JSON.stringify(options.body),
        }).catch(() => {
            throw new ZeeliVaultError("unreachable", "Zeeli Vault could not be reached.");
        });
        if (!response.ok) throw await failure(response, options.missingKeys === true);
        if (!schema) return undefined as T;
        const parsed = schema.safeParse(await response.json().catch(() => undefined));
        if (!parsed.success) throw new ZeeliVaultError("failed", "Zeeli Vault sent an unexpected response.");
        return parsed.data;
    }
}

const installationPath = ({ vaultInstallationId }: ZeeliVaultInstallationScope, call: string) =>
    `/api/fastploy/installations/${encodeURIComponent(vaultInstallationId)}/${call}`;

const environmentPath = ({ project, environment }: ZeeliVaultExchange) =>
    `/api/projects/${encodeURIComponent(project.id)}/environments/${encodeURIComponent(environment.id)}`;

function rateLimited(seconds: number) {
    return new ZeeliVaultError(
        "rate_limited",
        `Zeeli Vault is limiting requests. Try again in ${seconds} seconds.`,
        seconds,
    );
}

async function failure(response: Response, missingKeys: boolean): Promise<ZeeliVaultError> {
    if (response.status === 429) {
        const seconds = retryAfterSeconds(response.headers.get("retry-after"));
        client.blockedUntil = Date.now() + seconds * 1000;
        return rateLimited(seconds);
    }
    const body = errorResponse.safeParse(await response.json().catch(() => undefined));
    const coded = CODED_FAILURES.get(response.status === 401 ? "invalid_token" : (body.data?.code ?? ""));
    if (coded) return new ZeeliVaultError(...coded);
    if (missingKeys && response.status === 400 && body.data?.error) {
        return new ZeeliVaultError("missing_keys", body.data.error.slice(0, 500));
    }
    return new ZeeliVaultError("failed", `Zeeli Vault answered with status ${response.status}.`);
}

/** `Retry-After` is seconds or an HTTP date; bounded to one hour. */
function retryAfterSeconds(header: string | null): number {
    const value = header?.trim() ?? "";
    const seconds = /^\d+$/.test(value) ? Number(value) : Math.ceil((Date.parse(value) - Date.now()) / 1000);
    if (!Number.isFinite(seconds)) return DEFAULT_RETRY_AFTER_SECONDS;
    return Math.min(Math.max(seconds, 1), MAX_RETRY_AFTER_SECONDS);
}

const zeeliVaultAdapter = new ZeeliVaultAdapter();
export default zeeliVaultAdapter;

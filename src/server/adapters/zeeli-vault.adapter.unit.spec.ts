import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";

const issuer = vi.hoisted(() => ({
    sign: vi.fn(async (_claims: Record<string, unknown>, _lifetime: number) => "signed-jwt"),
}));
vi.mock("@/server/platform/token-issuer.service", () => ({
    default: { sign: issuer.sign, issuer: () => "https://app.fastploy.test" },
}));

import zeeliVaultAdapter, { ZeeliVaultError } from "@/server/adapters/zeeli-vault.adapter";

type Handler = (request: IncomingMessage, body: string, response: ServerResponse) => void;
type Call = { method?: string; url?: string; authorization?: string; body: string };

let server: Server;
let origin: string;
let calls: Call[];
let handlers: Record<string, Handler>;

const scope = { vaultLinkId: "link-1", organizationId: "org-1", projectId: "project-1", environmentId: "env-1" };
const json = (response: ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}) => {
    response.writeHead(status, { "Content-Type": "application/json", ...headers });
    response.end(JSON.stringify(body));
};
const exchangeBody = (minutes = 10) => ({
    token: `zv_${exchanges().length}`,
    expiresAt: new Date(Date.now() + minutes * 60_000).toISOString(),
    organization: { id: "vorg", name: "Acme" },
    project: { id: "vproj", name: "api" },
    environment: { id: "venv", name: "production" },
});
const exchanges = () => calls.filter(({ url }) => url === "/api/fastploy/exchange");

async function rejection(promise: Promise<unknown>) {
    const error = await promise.catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(ZeeliVaultError);
    return error as ZeeliVaultError;
}

beforeAll(async () => {
    server = createServer((request, response) => {
        let body = "";
        request.on("data", (chunk) => {
            body += chunk;
        });
        request.on("end", () => {
            calls.push({
                method: request.method,
                url: request.url,
                authorization: request.headers.authorization,
                body,
            });
            const handler = handlers[`${request.method} ${request.url}`];
            if (handler) handler(request, body, response);
            else json(response, 500, { error: "unexpected" });
        });
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(() => new Promise((resolve) => server.close(resolve)));

beforeEach(() => {
    calls = [];
    handlers = {
        "POST /api/fastploy/exchange": (_request, _body, response) => json(response, 201, exchangeBody()),
    };
    zeeliVaultAdapter.forgetTokens();
    issuer.sign.mockClear();
    vi.stubEnv("FP_ZEELI_VAULT_URL", origin);
});
afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
});

describe("ZeeliVaultAdapter", () => {
    it("builds the connect URL around a ten-minute vault-link request for the Environment", async () => {
        const url = new URL(
            await zeeliVaultAdapter.connectUrl({
                organizationId: "org-1",
                projectId: "project-1",
                environmentId: "env-1",
                organizationName: "Acme",
                projectName: "Shop",
                environmentName: "Production",
                requestedBy: "Ada",
                state: "state-value",
            }),
        );
        expect(`${url.origin}${url.pathname}`).toBe(`${origin}/connect/fastploy`);
        expect(url.searchParams.get("request")).toBe("signed-jwt");
        expect(issuer.sign).toHaveBeenCalledWith(
            {
                aud: origin,
                sub: "fastploy:organization:org-1:project:project-1:environment:env-1",
                organization_id: "org-1",
                project_id: "project-1",
                environment_id: "env-1",
                purpose: "vault-link",
                organization_name: "Acme",
                project_name: "Shop",
                environment_name: "Production",
                requested_by: "Ada",
                return_url: "https://app.fastploy.test/api/integrations/zeeli-vault/callback",
                state: "state-value",
            },
            600,
        );
    });

    it("exchanges a five-minute vault-read token once and reads state with the cached Vault token", async () => {
        handlers["GET /api/projects/vproj/environments/venv/state"] = (_request, _body, response) =>
            json(response, 200, { version: 4, updatedAt: "2026-09-23T12:00:00Z", keys: ["A", "B"] });

        expect(await zeeliVaultAdapter.state(scope)).toEqual({
            version: 4,
            updatedAt: "2026-09-23T12:00:00Z",
            keys: ["A", "B"],
        });
        await zeeliVaultAdapter.state(scope);

        expect(exchanges()).toHaveLength(1);
        expect(JSON.parse(exchanges()[0].body)).toEqual({ linkId: "link-1", token: "signed-jwt" });
        expect(issuer.sign).toHaveBeenCalledWith(
            {
                aud: origin,
                sub: "fastploy:organization:org-1:project:project-1:environment:env-1",
                organization_id: "org-1",
                project_id: "project-1",
                environment_id: "env-1",
                purpose: "vault-read",
            },
            300,
        );
        const reads = calls.filter(({ method }) => method === "GET");
        expect(reads.map(({ authorization }) => authorization)).toEqual(["Bearer zv_1", "Bearer zv_1"]);
    });

    it("exchanges again only shortly before the Vault token expires", async () => {
        handlers["POST /api/fastploy/exchange"] = (_request, _body, response) => json(response, 201, exchangeBody(1));
        await zeeliVaultAdapter.exchange(scope);
        await zeeliVaultAdapter.exchange(scope);
        expect(exchanges()).toHaveLength(2);

        handlers["POST /api/fastploy/exchange"] = (_request, _body, response) => json(response, 201, exchangeBody());
        await zeeliVaultAdapter.exchange(scope);
        await zeeliVaultAdapter.exchange(scope);
        expect(exchanges()).toHaveLength(3);
    });

    it("returns values literally, for chosen names and versions", async () => {
        const values = [
            { name: "MULTI", value: "line 1\nline 2" },
            { name: "SHELL", value: "$HOME \"quoted\" 'single' `tick`" },
        ];
        handlers["POST /api/projects/vproj/environments/venv/values"] = (_request, _body, response) =>
            json(response, 200, { values, version: 9 });

        expect(await zeeliVaultAdapter.values(scope, { names: ["MULTI", "SHELL"], version: 9 })).toEqual({
            values,
            version: 9,
        });
        await zeeliVaultAdapter.values(scope);
        const reads = calls.filter(({ url }) => url?.endsWith("/values"));
        expect(reads.map(({ body }) => JSON.parse(body))).toEqual([{ names: ["MULTI", "SHELL"], version: 9 }, {}]);
        expect(reads[0].authorization).toBe("Bearer zv_1");
    });

    it("types Vault's errors and forgets the token when the link or token is gone", async () => {
        handlers["POST /api/projects/vproj/environments/venv/values"] = (_request, body, response) => {
            const { version } = JSON.parse(body);
            if (version === 1) return json(response, 404, { error: "pruned", code: "version_unavailable" });
            json(response, 400, { error: "Keys need values before use: DATABASE_URL" });
        };
        const missing = await rejection(zeeliVaultAdapter.values(scope, { names: ["DATABASE_URL"] }));
        expect([missing.code, missing.message]).toEqual(["missing_keys", "Keys need values before use: DATABASE_URL"]);
        expect((await rejection(zeeliVaultAdapter.values(scope, { version: 1 }))).code).toBe("version_unavailable");
        expect(exchanges()).toHaveLength(1);

        handlers["GET /api/projects/vproj/environments/venv/state"] = (_request, _body, response) =>
            json(response, 401, { error: "expired" });
        expect((await rejection(zeeliVaultAdapter.state(scope))).code).toBe("invalid_token");
        await rejection(zeeliVaultAdapter.state(scope));
        expect(exchanges()).toHaveLength(2);

        handlers["POST /api/fastploy/exchange"] = (_request, _body, response) =>
            json(response, 404, { error: "unknown link", code: "link_not_found" });
        const gone = await rejection(zeeliVaultAdapter.state(scope));
        expect([gone.code, gone.message]).toEqual([
            "link_not_found",
            "Zeeli Vault no longer has this link. Connect Zeeli Vault again.",
        ]);
        handlers["POST /api/fastploy/exchange"] = (_request, _body, response) =>
            json(response, 401, { error: "bad signature", code: "invalid_token" });
        expect((await rejection(zeeliVaultAdapter.exchange(scope))).code).toBe("invalid_token");
        handlers["POST /api/fastploy/exchange"] = (_request, _body, response) => json(response, 400, { error: "bad" });
        expect((await rejection(zeeliVaultAdapter.exchange(scope))).message).toBe(
            "Zeeli Vault answered with status 400.",
        );
        handlers["POST /api/fastploy/exchange"] = (_request, _body, response) =>
            json(response, 404, { code: "constructor" });
        expect((await rejection(zeeliVaultAdapter.exchange(scope))).code).toBe("failed");
    });

    it("honours Retry-After: later calls wait without reaching Vault", async () => {
        handlers["POST /api/fastploy/exchange"] = (_request, _body, response) =>
            json(response, 429, { error: "slow down" }, { "Retry-After": "120" });
        const limited = await rejection(zeeliVaultAdapter.exchange(scope));
        expect([limited.code, limited.retryAfterSeconds]).toEqual(["rate_limited", 120]);
        const blocked = await rejection(zeeliVaultAdapter.state(scope));
        expect(blocked.code).toBe("rate_limited");
        expect(blocked.retryAfterSeconds).toBeLessThanOrEqual(120);
        expect(exchanges()).toHaveLength(1);

        const retryAt = new Date(Date.now() + 30_000).toUTCString();
        for (const [header, expected] of [
            [retryAt, 30],
            ["soon", 60],
            [undefined, 60],
            ["999999", 3600],
        ] as const) {
            zeeliVaultAdapter.forgetTokens();
            handlers["POST /api/fastploy/exchange"] = (_request, _body, response) =>
                json(response, 429, {}, header ? { "Retry-After": header } : {});
            const seconds = (await rejection(zeeliVaultAdapter.exchange(scope))).retryAfterSeconds ?? 0;
            expect(Math.abs(seconds - expected)).toBeLessThanOrEqual(1);
        }
    });

    it("never follows redirects and rejects unexpected responses", async () => {
        handlers["POST /api/fastploy/exchange"] = (_request, _body, response) => {
            response.writeHead(302, { Location: `${origin}/elsewhere` });
            response.end();
        };
        expect((await rejection(zeeliVaultAdapter.exchange(scope))).message).toBe(
            "Zeeli Vault answered with status 302.",
        );
        expect(calls.map(({ url }) => url)).toEqual(["/api/fastploy/exchange"]);

        handlers["POST /api/fastploy/exchange"] = (_request, _body, response) => json(response, 201, { token: "zv" });
        expect((await rejection(zeeliVaultAdapter.exchange(scope))).message).toBe(
            "Zeeli Vault sent an unexpected response.",
        );
    });

    it("reports an unreachable or slow Vault", async () => {
        const timeout = vi.spyOn(AbortSignal, "timeout").mockReturnValue(AbortSignal.abort());
        const slow = await rejection(zeeliVaultAdapter.exchange(scope));
        expect([slow.code, slow.message]).toEqual(["unreachable", "Zeeli Vault could not be reached."]);
        expect(timeout).toHaveBeenCalledWith(10_000);
        timeout.mockRestore();

        const closed = createServer();
        await new Promise<void>((resolve) => closed.listen(0, "127.0.0.1", resolve));
        const port = (closed.address() as AddressInfo).port;
        await new Promise((resolve) => closed.close(resolve));
        vi.stubEnv("FP_ZEELI_VAULT_URL", `http://127.0.0.1:${port}`);
        expect((await rejection(zeeliVaultAdapter.exchange(scope))).code).toBe("unreachable");
    });

    it("deletes the link with a freshly exchanged token and forgets it", async () => {
        handlers["DELETE /api/fastploy/links/link-1"] = (_request, _body, response) => {
            response.writeHead(204);
            response.end();
        };
        await zeeliVaultAdapter.exchange(scope);
        await zeeliVaultAdapter.deleteLink(scope);
        const removal = calls.find(({ method }) => method === "DELETE");
        expect(removal?.authorization).toBe("Bearer zv_2");
        expect(exchanges()).toHaveLength(2);
        // The deleted link's token is gone: reading again exchanges a new one.
        await zeeliVaultAdapter.exchange(scope);
        expect(exchanges()).toHaveLength(3);
    });

    it("builds the install URL around a ten-minute vault-install request for the Organization", async () => {
        const url = new URL(
            await zeeliVaultAdapter.installUrl({
                organizationId: "org-1",
                organizationName: "Acme",
                requestedBy: "Ada",
                state: "state-value",
            }),
        );
        expect(`${url.origin}${url.pathname}`).toBe(`${origin}/connect/fastploy`);
        expect(url.searchParams.get("install")).toBe("signed-jwt");
        expect(issuer.sign).toHaveBeenCalledWith(
            {
                aud: origin,
                sub: "fastploy:organization:org-1",
                organization_id: "org-1",
                purpose: "vault-install",
                organization_name: "Acme",
                requested_by: "Ada",
                return_url: "https://app.fastploy.test/api/integrations/zeeli-vault/installed",
                state: "state-value",
            },
            600,
        );
    });

    it("reads the catalog with a two-minute vault-installation token", async () => {
        const projects = [{ id: "p1", name: "Shop", environments: [{ id: "e1", name: "Production" }] }];
        handlers["POST /api/fastploy/installations/install-1/catalog"] = (_request, _body, response) =>
            json(response, 200, { organization: { id: "vorg", name: "Acme" }, selection: "all", projects });

        const catalog = await zeeliVaultAdapter.catalog({ organizationId: "org-1", vaultInstallationId: "install-1" });

        expect(catalog).toEqual({ organization: { id: "vorg", name: "Acme" }, selection: "all", projects });
        const call = calls.find(({ url: reqUrl }) => reqUrl === "/api/fastploy/installations/install-1/catalog");
        expect(JSON.parse(call?.body ?? "{}")).toEqual({ token: "signed-jwt" });
        expect(issuer.sign).toHaveBeenCalledWith(
            {
                aud: origin,
                sub: "fastploy:organization:org-1",
                organization_id: "org-1",
                purpose: "vault-installation",
            },
            120,
        );
    });

    it("links through the installation with no browser, and returns Vault's names", async () => {
        handlers["POST /api/fastploy/installations/install-1/links"] = (_request, _body, response) =>
            json(response, 201, {
                linkId: "link-9",
                organization: { id: "vorg", name: "Acme" },
                project: { id: "p1", name: "Shop" },
                environment: { id: "e1", name: "Production" },
            });

        const link = await zeeliVaultAdapter.linkThroughInstallation(
            { organizationId: "org-1", vaultInstallationId: "install-1" },
            {
                vaultProjectId: "p1",
                vaultEnvironmentId: "e1",
                fastploy: {
                    projectId: "project-1",
                    projectName: "Shop",
                    environmentId: "env-1",
                    environmentName: "Production",
                    requestedBy: "Ada",
                },
            },
        );

        expect(link).toEqual({
            linkId: "link-9",
            organization: { id: "vorg", name: "Acme" },
            project: { id: "p1", name: "Shop" },
            environment: { id: "e1", name: "Production" },
        });
        const call = calls.find(({ url: reqUrl }) => reqUrl === "/api/fastploy/installations/install-1/links");
        expect(JSON.parse(call?.body ?? "{}")).toEqual({
            token: "signed-jwt",
            projectId: "p1",
            environmentId: "e1",
            fastploy: {
                projectId: "project-1",
                projectName: "Shop",
                environmentId: "env-1",
                environmentName: "Production",
                requestedBy: "Ada",
            },
        });
    });

    it("removes an installation, encoding its id in the path", async () => {
        handlers["POST /api/fastploy/installations/inst%2Fslash/remove"] = (_request, _body, response) => {
            response.writeHead(204);
            response.end();
        };
        await expect(
            zeeliVaultAdapter.removeInstallation({ organizationId: "org-1", vaultInstallationId: "inst/slash" }),
        ).resolves.toBeUndefined();
    });

    it("maps installation_not_found to its own error code and message", async () => {
        handlers["POST /api/fastploy/installations/install-1/catalog"] = (_request, _body, response) =>
            json(response, 404, { error: "gone", code: "installation_not_found" });
        const error = await rejection(
            zeeliVaultAdapter.catalog({ organizationId: "org-1", vaultInstallationId: "install-1" }),
        );
        expect([error.code, error.message]).toEqual([
            "installation_not_found",
            "Zeeli Vault no longer has this installation. Connect Zeeli Vault again.",
        ]);
    });

    it("refuses plain HTTP to a Vault that is not on this machine", async () => {
        vi.stubEnv("FP_ZEELI_VAULT_URL", "http://vault.example.com");
        await expect(zeeliVaultAdapter.exchange(scope)).rejects.toThrow("FP_ZEELI_VAULT_URL must be");
        expect(calls).toHaveLength(0);
    });
});

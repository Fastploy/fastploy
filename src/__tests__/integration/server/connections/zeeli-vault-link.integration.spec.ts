import { createPublicKey, verify } from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import {
    createPrismaTestContext,
    createTestOrganizationAndCompute,
    createTestProjectAndEnvironment,
} from "@/__tests__/prisma-test.utils";
import { jwks as getJwks } from "@/api/raw/well-known";
import { zeeliVaultCallback as callback } from "@/api/raw/zeeli-vault-callback";
import zeeliVaultAdapter from "@/server/adapters/zeeli-vault.adapter";
import userSessionService from "@/server/auth/user-session.service";
import zeeliVaultLinkService from "@/server/connections/zeeli-vault-link.service";
import type { UserSession } from "@/shared/model/sim-session.model";

type Claims = Record<string, string | number>;
type FastployIds = { organization_id: string; project_id: string; environment_id: string };
type Reply = [status: number, payload?: unknown];

const ISSUER = "https://app.fastploy.test";
const decode = (part: string) => JSON.parse(Buffer.from(part, "base64url").toString("utf8"));

/** Zeeli Vault's side of the contract, verifying Fastploy's tokens against its published JWKS. */
class FakeVault {
    server!: Server;
    origin = "";
    links = new Map<string, FastployIds>();
    seen = new Set<string>();
    requests: { method?: string; url?: string; authorization?: string }[] = [];
    failDeletes = false;

    async start() {
        this.server = createServer((request, response) => {
            let body = "";
            request.on("data", (chunk) => {
                body += chunk;
            });
            request.on("end", () => void this.handle(request, body, response));
        });
        await new Promise<void>((resolve) => this.server.listen(0, "127.0.0.1", resolve));
        this.origin = `http://127.0.0.1:${(this.server.address() as AddressInfo).port}`;
    }

    stop() {
        return new Promise((resolve) => this.server.close(resolve));
    }

    async verify(token: string, purpose: string): Promise<Claims | null> {
        const [header, payload, signature] = token.split(".");
        const { keys } = await (await getJwks()).json();
        const jwk = keys.find(({ kid }: { kid: string }) => kid === decode(header).kid);
        const signed =
            jwk &&
            decode(header).alg === "ES256" &&
            verify(
                "sha256",
                Buffer.from(`${header}.${payload}`),
                { key: createPublicKey({ key: jwk, format: "jwk" }), dsaEncoding: "ieee-p1363" },
                Buffer.from(signature, "base64url"),
            );
        const claims = decode(payload) as Claims;
        const valid =
            signed &&
            claims.iss === ISSUER &&
            claims.aud === this.origin &&
            claims.purpose === purpose &&
            Number(claims.exp) - Number(claims.iat) <= 600 &&
            !this.seen.has(String(claims.jti));
        if (!valid) return null;
        this.seen.add(String(claims.jti));
        return claims;
    }

    private async handle(request: IncomingMessage, body: string, response: ServerResponse) {
        const authorization = request.headers.authorization;
        this.requests.push({ method: request.method, url: request.url, authorization });
        const bearerLink = authorization?.replace("Bearer zv_", "") ?? "";
        const [status, payload] = await this.answer(`${request.method} ${request.url}`, body, bearerLink);
        response.writeHead(status, { "Content-Type": "application/json" });
        response.end(payload === undefined ? undefined : JSON.stringify(payload));
    }

    private async answer(route: string, body: string, bearerLink: string): Promise<Reply> {
        if (route === "POST /api/fastploy/exchange") return this.exchange(JSON.parse(body));
        if (!this.links.has(bearerLink)) return [401, { error: "unauthorized" }];
        if (route === "GET /api/projects/vault-project/environments/vault-env/state") {
            return [200, { version: 5, updatedAt: new Date().toISOString(), keys: ["DATABASE_URL"] }];
        }
        if (route === `DELETE /api/fastploy/links/${bearerLink}`) return this.removeLink(bearerLink);
        return [404, { error: "not found" }];
    }

    private async exchange({ linkId, token }: { linkId: string; token: string }): Promise<Reply> {
        const link = this.links.get(linkId);
        if (!link) return [404, { error: "unknown link", code: "link_not_found" }];
        const claims = await this.verify(token, "vault-read");
        const ids = ["organization_id", "project_id", "environment_id"] as const;
        if (!claims || !ids.every((key) => claims[key] === link[key])) {
            return [401, { error: "invalid token", code: "invalid_token" }];
        }
        return [
            201,
            {
                token: `zv_${linkId}`,
                expiresAt: new Date(Date.now() + 10 * 60_000).toISOString(),
                organization: { id: "vault-org", name: "Acme Vault" },
                project: { id: "vault-project", name: "shop" },
                environment: { id: "vault-env", name: "production" },
            },
        ];
    }

    private removeLink(linkId: string): Reply {
        if (this.failDeletes) return [503, { error: "unavailable" }];
        this.links.delete(linkId);
        return [204];
    }
}

describe("Zeeli Vault link", () => {
    const ctx = createPrismaTestContext("zeeli-vault-link");
    const vault = new FakeVault();
    let session: UserSession;

    beforeAll(() => vault.start());
    afterAll(() => vault.stop());

    beforeEach(async () => {
        vi.stubEnv("PUBLIC_URL", ISSUER);
        vi.stubEnv("FP_ZEELI_VAULT_URL", vault.origin);
        zeeliVaultAdapter.forgetTokens();
        vault.links.clear();
        vault.requests = [];
        vault.failDeletes = false;
        const { organization } = await createTestOrganizationAndCompute("zeeli-vault");
        const user = await ctx.getDataAccess().client.user.create({
            data: { id: crypto.randomUUID(), email: "ada@example.com", name: "Ada Lovelace" },
        });
        session = { userId: user.id, email: user.email, organizationId: organization.id, organizationRole: "owner" };
    });
    afterEach(() => {
        vi.unstubAllEnvs();
        vi.restoreAllMocks();
    });

    async function newEnvironment(label: string) {
        const scope = await ctx.getDataAccess().client.compute.findFirstOrThrow({
            where: { organizationId: session.organizationId },
        });
        return (await createTestProjectAndEnvironment(label, session.organizationId, scope.id)).environment;
    }

    /** Clicks Connect Zeeli Vault and lets Vault create the link, as its /connect/fastploy page does. */
    async function linkAtVault(environmentId: string, linkId: string, ids?: FastployIds) {
        const request = new URL(await zeeliVaultLinkService.startConnect(session, environmentId)).searchParams.get(
            "request",
        );
        const claims = await vault.verify(request ?? "", "vault-link");
        expect(claims).not.toBeNull();
        vault.links.set(linkId, ids ?? (claims as FastployIds & Claims));
        return claims as Claims;
    }

    async function returnFromVault(claims: Claims, linkId: string, as: UserSession = session) {
        vi.spyOn(userSessionService, "getFromHeaders").mockResolvedValue(as);
        const url = new URL(String(claims.return_url));
        url.searchParams.set("state", String(claims.state));
        url.searchParams.set("link", linkId);
        const location = (await callback(new Request(url))).headers.get("location") ?? "";
        return new URL(location);
    }

    it("connects an Environment after verifying the link at Vault, and uses the request once", async () => {
        const environment = await newEnvironment("connect");
        const claims = await linkAtVault(environment.id, "link_1");
        expect(claims).toMatchObject({
            purpose: "vault-link",
            sub: `fastploy:organization:${session.organizationId}:project:${environment.projectId}:environment:${environment.id}`,
            organization_name: "zeeli-vault Organization",
            project_name: "connect Project",
            environment_name: "Production",
            requested_by: "Ada Lovelace",
            return_url: `${ISSUER}/api/integrations/zeeli-vault/callback`,
        });
        const db = ctx.getDataAccess().client;
        const stored = await db.zeeliVaultLinkRequest.findFirstOrThrow({ where: { environmentId: environment.id } });
        expect(stored.stateDigest).not.toBe(claims.state);

        const location = await returnFromVault(claims, "link_1");
        expect(location.pathname).toBe(`/${environment.projectId}/${environment.id}`);
        expect(Object.fromEntries(location.searchParams)).toEqual({ zeeliVault: "connected" });
        expect(await db.zeeliVaultLink.findUniqueOrThrow({ where: { environmentId: environment.id } })).toMatchObject({
            vaultLinkId: "link_1",
            vaultOrganizationId: "vault-org",
            vaultOrganizationName: "Acme Vault",
            vaultProjectName: "shop",
            vaultEnvironmentId: "vault-env",
            vaultEnvironmentName: "production",
            autoDeploy: false,
            latestVersion: 5,
            lastError: null,
            createdByUserId: session.userId,
        });
        expect(vault.requests.map(({ method, url }) => `${method} ${url}`)).toEqual([
            "POST /api/fastploy/exchange",
            "GET /api/projects/vault-project/environments/vault-env/state",
        ]);

        expect((await returnFromVault(claims, "link_1")).searchParams.get("zeeliVault")).toBe("used");
        await expect(zeeliVaultLinkService.startConnect(session, environment.id)).rejects.toThrow("already connected");
        await zeeliVaultLinkService.setAutoDeploy(session.organizationId, environment.id, true);
        expect(await zeeliVaultLinkService.getView(session.organizationId, environment.id)).toMatchObject({
            vaultEnvironmentName: "production",
            autoDeploy: true,
        });
    });

    it("rejects another user's request, an expired one, and a link made for another Environment", async () => {
        const environment = await newEnvironment("reject");
        const claims = await linkAtVault(environment.id, "link_1");
        const db = ctx.getDataAccess().client;

        const stranger = await db.user.create({
            data: { id: crypto.randomUUID(), email: "eve@example.com", name: "Eve" },
        });
        const foreign = await returnFromVault(claims, "link_1", { ...session, userId: stranger.id });
        expect(`${foreign.pathname}${foreign.search}`).toBe("/projects?zeeliVault=invalid");

        const other = await newEnvironment("other");
        const otherClaims = await linkAtVault(other.id, "link_2", claims as FastployIds & Claims);
        const mismatched = await returnFromVault(otherClaims, "link_2");
        expect(`${mismatched.pathname}${mismatched.search}`).toBe(
            `/${other.projectId}/${other.id}?zeeliVault=invalid_token`,
        );

        await db.zeeliVaultLinkRequest.updateMany({ data: { expiresAt: new Date(Date.now() - 1000) } });
        expect((await returnFromVault(claims, "link_1")).searchParams.get("zeeliVault")).toBe("expired");
        expect(await db.zeeliVaultLink.count()).toBe(0);
        expect(await db.zeeliVaultLinkRequest.count({ where: { consumedAt: { not: null } } })).toBe(0);
    });

    it("disconnects at Vault with a fresh token, and locally even when Vault cannot", async () => {
        const environment = await newEnvironment("disconnect");
        await returnFromVault(await linkAtVault(environment.id, "link_1"), "link_1");
        vault.requests = [];

        expect(await zeeliVaultLinkService.disconnect(session.organizationId, environment.id)).toEqual({
            vaultError: undefined,
        });
        expect(vault.requests.map(({ method, url }) => `${method} ${url}`)).toEqual([
            "POST /api/fastploy/exchange",
            "DELETE /api/fastploy/links/link_1",
        ]);
        expect(vault.requests[1].authorization).toBe("Bearer zv_link_1");
        expect(vault.links.has("link_1")).toBe(false);
        const db = ctx.getDataAccess().client;
        expect(await db.zeeliVaultLink.count()).toBe(0);

        await returnFromVault(await linkAtVault(environment.id, "link_3"), "link_3");
        vault.failDeletes = true;
        expect(await zeeliVaultLinkService.disconnect(session.organizationId, environment.id)).toEqual({
            vaultError: "Zeeli Vault answered with status 503.",
        });
        expect(await db.zeeliVaultLink.count()).toBe(0);
        expect(vault.links.has("link_3")).toBe(true);
    });
});

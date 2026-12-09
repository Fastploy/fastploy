import { randomUUID } from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import {
    createPrismaTestContext,
    createTestOrganizationAndCompute,
    createTestProjectAndEnvironment,
} from "@/__tests__/prisma-test.utils";
import zeeliVaultAdapter from "@/server/adapters/zeeli-vault.adapter";
import appService from "@/server/apps/app.service";
import appDeletionService from "@/server/apps/app-deletion.service";
import appVariablesService from "@/server/apps/app-variables.service";
import zeeliVaultLinkService from "@/server/connections/zeeli-vault-link.service";
import { resolveDeploymentVariables } from "@/server/deployments/deployment-variables.utils";
import previewDeploymentService from "@/server/deployments/preview-deployment.service";
import environmentService from "@/server/projects/environment.service";
import { CryptoUtils } from "@/server/utils/crypto.utils";
import { EnvVarUtils } from "@/server/utils/env-var.utils";

const ISSUER = "https://app.fastploy.test";
const SHA = "c".repeat(40);
/** `${{environment.DATABASE_URL}}`, spelled out so it isn't mistaken for a template placeholder. */
const DATABASE_REFERENCE = ["$", "{{", "environment.DATABASE_URL", "}}"].join("");

/** Zeeli Vault with one environment per link; each link's token reads only its own environment. */
class FakeVault {
    server!: Server;
    origin = "";
    values: Record<string, Record<string, string>> = {
        "link-production": { STRIPE_KEY: "sk_live_production", SENTRY_DSN: "production-dsn" },
        "link-preview": { STRIPE_KEY: "sk_test_preview", SENTRY_DSN: "preview-dsn" },
    };
    requests: { route: string; link: string }[] = [];

    async start() {
        this.server = createServer((request, response) => {
            let body = "";
            request.on("data", (chunk) => {
                body += chunk;
            });
            request.on("end", () => this.handle(request, body, response));
        });
        await new Promise<void>((resolve) => this.server.listen(0, "127.0.0.1", resolve));
        this.origin = `http://127.0.0.1:${(this.server.address() as AddressInfo).port}`;
    }

    stop() {
        return new Promise((resolve) => this.server.close(resolve));
    }

    private handle(request: IncomingMessage, body: string, response: ServerResponse) {
        const route = `${request.method} ${request.url}`;
        const link =
            route === "POST /api/fastploy/exchange"
                ? JSON.parse(body).linkId
                : (request.headers.authorization ?? "").replace("Bearer zv_", "");
        this.requests.push({ route, link });
        const [status, payload] = this.answer(route, link, body);
        response.writeHead(status, { "Content-Type": "application/json" });
        response.end(JSON.stringify(payload));
    }

    private answer(route: string, link: string, body: string): [number, unknown] {
        const values = this.values[link];
        if (!values) return [404, { error: "unknown link", code: "link_not_found" }];
        const environment = link.replace("link-", "vault-");
        if (route === "POST /api/fastploy/exchange") {
            return [
                201,
                {
                    token: `zv_${link}`,
                    expiresAt: new Date(Date.now() + 10 * 60_000).toISOString(),
                    organization: { id: "vault-org", name: "Acme Vault" },
                    project: { id: "vault-project", name: "shop" },
                    environment: { id: environment, name: environment },
                },
            ];
        }
        if (route !== `POST /api/projects/vault-project/environments/${environment}/values`) return [404, {}];
        const { names } = JSON.parse(body) as { names?: string[] };
        const selected = Object.entries(values).filter(([name]) => !names || names.includes(name));
        return [200, { values: selected.map(([name, value]) => ({ name, value })), version: 3 }];
    }
}

describe("Pull request preview isolation", () => {
    const ctx = createPrismaTestContext("preview-isolation");
    const vault = new FakeVault();
    let organizationId: string;
    let projectId: string;
    let production: string;
    let preview: string;
    let appId: string;

    beforeAll(() => vault.start());
    afterAll(() => vault.stop());

    beforeEach(async () => {
        vi.stubEnv("PUBLIC_URL", ISSUER);
        vi.stubEnv("FP_ZEELI_VAULT_URL", vault.origin);
        zeeliVaultAdapter.forgetTokens();
        vault.requests = [];
        vi.spyOn(appService, "buildAndDeploy").mockResolvedValue("deployment");
        vi.spyOn(appDeletionService, "deleteById").mockResolvedValue();
        const db = ctx.getDataAccess().client;
        const { organization, compute } = await createTestOrganizationAndCompute("preview-isolation");
        const created = await createTestProjectAndEnvironment("previews", organization.id, compute.id);
        organizationId = organization.id;
        projectId = created.project.id;
        production = created.environment.id;
        preview = (
            await db.environment.create({
                data: {
                    id: randomUUID(),
                    organizationId,
                    projectId,
                    computeId: compute.id,
                    name: "Preview",
                    slug: "preview",
                    type: "DEVELOPMENT",
                },
            })
        ).id;
        await db.environmentVariables.createMany({
            data: [
                {
                    environmentId: production,
                    encryptedVariables: EnvVarUtils.encrypt({ DATABASE_URL: "postgres://production-db" }),
                },
                {
                    environmentId: preview,
                    encryptedVariables: EnvVarUtils.encrypt({ DATABASE_URL: "postgres://preview-db" }),
                },
            ],
        });
        await linkVault(production, "link-production");
        const installation = await db.gitHubAppInstallation.create({
            data: {
                organizationId,
                installationId: "4242",
                accountLogin: "acme",
                accountType: "Organization",
                repositorySelection: "all",
                permissions: {},
            },
        });
        appId = (
            await db.app.create({
                data: {
                    name: "web",
                    projectId,
                    environmentId: production,
                    sourceType: "GITHUB",
                    githubAppInstallationId: installation.id,
                    githubRepositoryOwner: "acme",
                    githubRepositoryName: "shop",
                    gitBranch: "main",
                    networkPolicyPeerAppIds: '["production-database"]',
                    encryptedVariables: EnvVarUtils.encrypt({
                        SESSION_SECRET: "production-session-secret",
                        DATABASE_URL: DATABASE_REFERENCE,
                    }),
                    appFileMounts: {
                        create: [
                            { containerMountPath: "/etc/app/key.pem", content: CryptoUtils.encrypt("production-key") },
                        ],
                    },
                },
            })
        ).id;
    });
    afterEach(() => {
        vi.unstubAllEnvs();
        vi.restoreAllMocks();
    });

    async function linkVault(environmentId: string, vaultLinkId: string) {
        await ctx.getDataAccess().client.zeeliVaultLink.create({
            data: {
                environmentId,
                vaultLinkId,
                vaultOrganizationId: "vault-org",
                vaultOrganizationName: "Acme Vault",
                vaultProjectId: "vault-project",
                vaultProjectName: "shop",
                vaultEnvironmentId: vaultLinkId.replace("link-", "vault-"),
                vaultEnvironmentName: vaultLinkId.replace("link-", ""),
            },
        });
    }

    /** Turns previews on, sets Preview variables, and opens pull request #7. Returns the preview's ID. */
    async function openPullRequest(previewVariables: string) {
        await previewDeploymentService.saveSettings(appId, preview);
        const { form } = (await appVariablesService.getViews(appId, true)).preview;
        await appVariablesService.save(
            appId,
            { variables: previewVariables, revision: form?.revision ?? "" },
            "preview",
        );
        const deployed = await previewDeploymentService.handlePullRequest(
            {
                action: "opened",
                number: 7,
                installation: { id: 4242 },
                pull_request: {
                    title: "Try checkout",
                    head: { ref: "feature/checkout", sha: SHA, repo: { full_name: "acme/shop" } },
                    base: { ref: "main", repo: { full_name: "acme/shop", name: "shop", owner: { login: "acme" } } },
                },
            },
            () => randomUUID(),
        );
        expect(deployed).toBe(1);
        const created = await ctx.getDataAccess().client.app.findFirstOrThrow({ where: { previewSourceAppId: appId } });
        return created.id;
    }

    it("refuses previews in the App's own Environment, a production Environment, or outside its Project", async () => {
        await expect(previewDeploymentService.saveSettings(appId, production)).rejects.toThrow(
            "Choose another Environment for previews.",
        );
        const compute = await firstCompute();
        const productionEu = await ctx.getDataAccess().client.environment.create({
            data: {
                id: randomUUID(),
                organizationId,
                projectId,
                computeId: compute.id,
                name: "Production EU",
                slug: "production-eu",
                type: "PRODUCTION",
            },
        });
        await expect(previewDeploymentService.saveSettings(appId, productionEu.id)).rejects.toThrow(
            "Choose an Environment that is not production.",
        );
        const other = await createTestProjectAndEnvironment("other", organizationId, compute.id);
        await expect(previewDeploymentService.saveSettings(appId, other.environment.id)).rejects.toThrow(
            "Choose an Environment of this Project.",
        );
        const stored = await ctx.getDataAccess().client.app.findUniqueOrThrow({ where: { id: appId } });
        expect(stored.previewEnvironmentId).toBeNull();
    });

    it("deploys a preview in the Preview Environment with only the Preview variables, resolved there", async () => {
        const previewId = await openPullRequest(`API_URL=${DATABASE_REFERENCE}\nFEATURE_FLAGS=all`);
        const stored = await ctx.getDataAccess().client.app.findUniqueOrThrow({
            where: { id: previewId },
            include: { appFileMounts: true },
        });
        expect(stored).toMatchObject({
            environmentId: preview,
            gitBranch: "feature/checkout",
            encryptedVariables: null,
            encryptedPreviewVariables: null,
            networkPolicyPeerAppIds: null,
            securityContextPrivileged: false,
            appFileMounts: [],
        });
        // The Deployment ID the delivery gives this App, so a redelivery deploys it once.
        expect(appService.buildAndDeploy).toHaveBeenCalledWith(
            previewId,
            false,
            expect.any(String),
            { gitCommitHash: SHA, gitCommitMessage: "Try checkout" },
            { trigger: "push", triggeredBy: null },
        );

        const snapshot = await appService.getExtendedForSnapshot(previewId);
        expect(snapshot.variables).toEqual({ API_URL: DATABASE_REFERENCE, FEATURE_FLAGS: "all" });
        expect(snapshot.environment).toMatchObject({
            id: preview,
            sharedVariables: { DATABASE_URL: "postgres://preview-db" },
        });
        const { variables } = resolveDeploymentVariables({
            app: snapshot.variables,
            shared: snapshot.environment.sharedVariables ?? {},
        });
        expect(variables).toEqual({ API_URL: "postgres://preview-db", FEATURE_FLAGS: "all" });
        for (const secret of ["production-session-secret", "production-db", "production-key"])
            expect(JSON.stringify(snapshot)).not.toContain(secret);

        // The App itself still deploys with its own variables in its own Environment.
        const source = await appService.getExtendedForSnapshot(appId);
        expect(
            resolveDeploymentVariables({ app: source.variables, shared: source.environment.sharedVariables ?? {} }),
        ).toMatchObject({
            variables: { SESSION_SECRET: "production-session-secret", DATABASE_URL: "postgres://production-db" },
        });

        // A preview shows its App's Preview variable names and cannot take variables of its own.
        expect((await appVariablesService.getViews(previewId, true)).app).toEqual({
            names: ["API_URL", "FEATURE_FLAGS"],
        });
        await expect(
            appVariablesService.save(previewId, { variables: "SESSION_SECRET=x", revision: "" }),
        ).rejects.toThrow("A preview deploys with its App's Preview variables.");
    });

    it("reads Zeeli Vault only through the Preview Environment's link", async () => {
        await linkVault(preview, "link-preview");
        const previewId = await openPullRequest("");
        const snapshot = await appService.getExtendedForSnapshot(previewId);

        const read = await zeeliVaultLinkService.valuesForDeployment(randomUUID(), snapshot);

        expect(read).toMatchObject({
            values: { STRIPE_KEY: "sk_test_preview", SENTRY_DSN: "preview-dsn" },
            environmentName: "preview",
        });
        expect(vault.requests.map(({ link }) => link)).toEqual(["link-preview", "link-preview"]);
    });

    it("gives a preview no Zeeli Vault values when its Preview Environment has no link", async () => {
        const previewId = await openPullRequest("");
        const snapshot = await appService.getExtendedForSnapshot(previewId);

        expect(await zeeliVaultLinkService.valuesForDeployment(randomUUID(), snapshot)).toBeUndefined();
        expect(vault.requests).toEqual([]);
    });

    it("keeps the Preview Environment until previews leave it, and deletes previews when they move", async () => {
        const previewId = await openPullRequest("");
        await expect(environmentService.delete(organizationId, preview, "Preview")).rejects.toThrow(
            "Pull request previews of web run in this Environment. Turn them off or choose another Preview Environment first.",
        );

        await previewDeploymentService.saveSettings(appId, null);
        expect(appDeletionService.deleteById).toHaveBeenCalledWith(previewId);
        const stored = await ctx.getDataAccess().client.app.findUniqueOrThrow({ where: { id: appId } });
        expect(stored.previewEnvironmentId).toBeNull();
    });

    it("turns previews off when the Preview Environment goes with its Compute", async () => {
        await openPullRequest("");
        await ctx.getDataAccess().client.environment.delete({ where: { id: preview } });

        const stored = await ctx.getDataAccess().client.app.findMany({ where: { projectId } });
        expect(stored.map(({ id, previewEnvironmentId }) => ({ id, previewEnvironmentId }))).toEqual([
            { id: appId, previewEnvironmentId: null },
        ]);
    });

    async function firstCompute() {
        return ctx.getDataAccess().client.compute.findFirstOrThrow({ where: { organizationId } });
    }
});

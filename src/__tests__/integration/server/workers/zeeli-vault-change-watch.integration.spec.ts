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
import appVariablesService from "@/server/apps/app-variables.service";
import zeeliVaultLinkService from "@/server/connections/zeeli-vault-link.service";
import appDeploymentService, { decodeAppDeploymentSnapshot } from "@/server/deployments/app-deployment.service";
import projectDeploymentService from "@/server/deployments/project-deployment.service";
import { DeploymentFailedException } from "@/shared/model/service.exception.model";
import zeeliVaultChangeWatchService from "@/worker/jobs/zeeli-vault-change-watch.service";

type Values = Record<string, string>;
type Reply = [status: number, payload?: unknown];

const ORIGIN = { trigger: "vault", triggeredBy: null } as const;
const ROLLBACK = { trigger: "rollback", triggeredBy: "Alex" } as const;
const ISSUER = "https://app.fastploy.test";
const ENVIRONMENT_PATH = "/api/projects/vault-project/environments/vault-env";

/** Zeeli Vault's reading endpoints for one link, with a version history that can be pruned. */
class FakeVault {
    server!: Server;
    origin = "";
    linked = true;
    versions = new Map<number, Values>();
    requests: string[] = [];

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

    get version() {
        return Math.max(...this.versions.keys());
    }

    publish(values: Values) {
        this.versions.set(this.versions.size === 0 ? 1 : this.version + 1, values);
    }

    private handle(request: IncomingMessage, body: string, response: ServerResponse) {
        const route = `${request.method} ${request.url}`;
        this.requests.push(route);
        const [status, payload] = this.answer(route, body);
        response.writeHead(status, { "Content-Type": "application/json" });
        response.end(payload === undefined ? undefined : JSON.stringify(payload));
    }

    private answer(route: string, body: string): Reply {
        if (!this.linked) return [404, { error: "unknown link", code: "link_not_found" }];
        if (route === "POST /api/fastploy/exchange") {
            return [
                201,
                {
                    token: "zv_test",
                    expiresAt: new Date(Date.now() + 10 * 60_000).toISOString(),
                    organization: { id: "vault-org", name: "Acme Vault" },
                    project: { id: "vault-project", name: "shop" },
                    environment: { id: "vault-env", name: "production" },
                },
            ];
        }
        if (route === `GET ${ENVIRONMENT_PATH}/state`) {
            const keys = Object.keys(this.versions.get(this.version) ?? {}).sort();
            return [200, { version: this.version, updatedAt: new Date().toISOString(), keys }];
        }
        if (route === `POST ${ENVIRONMENT_PATH}/values`) return this.values(JSON.parse(body));
        return [404, { error: "not found" }];
    }

    private values({ names, version = this.version }: { names?: string[]; version?: number }): Reply {
        const values = this.versions.get(version);
        if (!values) return [404, { error: "pruned", code: "version_unavailable" }];
        const missing = (names ?? []).filter((name) => !(name in values));
        if (missing.length > 0) return [400, { error: `These keys have no value: ${missing.join(", ")}` }];
        const selected = Object.entries(values).filter(([name]) => !names || names.includes(name));
        return [200, { values: selected.map(([name, value]) => ({ name, value })), version }];
    }
}

describe("Zeeli Vault change detection", () => {
    const ctx = createPrismaTestContext("zeeli-vault-changes");
    const vault = new FakeVault();
    let organizationId: string;
    let environmentId: string;
    let apps: Record<"web" | "worker" | "cache" | "fresh" | "database", string>;

    beforeAll(() => vault.start());
    afterAll(() => vault.stop());

    beforeEach(async () => {
        vi.stubEnv("PUBLIC_URL", ISSUER);
        vi.stubEnv("FP_ZEELI_VAULT_URL", vault.origin);
        zeeliVaultAdapter.forgetTokens();
        vault.linked = true;
        vault.versions.clear();
        vault.publish({ A: "1", B: "1", C: "1" });
        const db = ctx.getDataAccess().client;
        const { organization, compute } = await createTestOrganizationAndCompute("zeeli-vault-changes");
        const { project, environment } = await createTestProjectAndEnvironment("vault", organization.id, compute.id);
        organizationId = organization.id;
        environmentId = environment.id;
        await db.zeeliVaultLink.create({
            data: {
                environmentId,
                vaultLinkId: "link-1",
                vaultOrganizationId: "vault-org",
                vaultOrganizationName: "Acme Vault",
                vaultProjectId: "vault-project",
                vaultProjectName: "shop",
                vaultEnvironmentId: "vault-env",
                vaultEnvironmentName: "production",
                latestVersion: 1,
            },
        });
        const create = async (name: string, data: Record<string, unknown> = {}) =>
            (
                await db.app.create({
                    data: {
                        name,
                        projectId: project.id,
                        environmentId,
                        sourceType: "CONTAINER",
                        containerImageSource: `${name}:1`,
                        ...data,
                    },
                })
            ).id;
        apps = {
            web: await create("web"),
            worker: await create("worker", { vaultSelection: "SELECTED", vaultKeys: ["B"] }),
            cache: await create("cache", { vaultSelection: "SELECTED", vaultKeys: ["C"] }),
            fresh: await create("fresh"),
            database: await create("database", { appType: "POSTGRES" }),
        };
        for (const appId of [apps.web, apps.worker, apps.cache, apps.database]) await deploy(appId);
    });
    afterEach(() => {
        vi.unstubAllEnvs();
        vi.restoreAllMocks();
    });

    /** Reserves a Deployment, reads Vault as its rollout does, and marks it applied. */
    async function deploy(appId: string, reserve?: (deploymentId: string) => Promise<unknown>) {
        const deploymentId = randomUUID();
        if (reserve) await reserve(deploymentId);
        else
            await appDeploymentService.reserve(appId, deploymentId, false, ORIGIN, (tx) =>
                appService.getExtendedForSnapshot(appId, tx),
            );
        const db = ctx.getDataAccess().client;
        const { encryptedApp } = await db.appDeployment.findUniqueOrThrow({ where: { id: deploymentId } });
        const read = await zeeliVaultLinkService.valuesForDeployment(
            deploymentId,
            decodeAppDeploymentSnapshot(encryptedApp),
        );
        await db.appDeployment.update({ where: { id: deploymentId }, data: { status: "APPLIED" } });
        return { deploymentId, read };
    }

    const pending = async () =>
        Object.fromEntries(
            (await projectDeploymentService.getPending(organizationId, environmentId, Object.values(apps))).map(
                ({ appId, changes }) => [appId, changes],
            ),
        );
    const valueReads = () => vault.requests.filter((route) => route.endsWith("/values"));

    it("records what each Deployment read, and lists only Apps whose selected values changed", async () => {
        const db = ctx.getDataAccess().client;
        const web = await db.appDeployment.findFirstOrThrow({ where: { appId: apps.web } });
        expect(web).toMatchObject({
            vaultVersion: 1,
            vaultEnvironmentId: "vault-env",
            vaultProjectName: "shop",
            vaultEnvironmentName: "production",
            vaultDigest: expect.any(String),
        });
        expect(await db.appDeployment.findFirstOrThrow({ where: { appId: apps.database } })).toMatchObject({
            vaultVersion: null,
            vaultDigest: null,
        });

        await zeeliVaultChangeWatchService.checkAll();
        expect(await pending()).toEqual({ [apps.fresh]: ["New App"] });
        expect((await db.app.findUniqueOrThrow({ where: { id: apps.web } })).vaultDigest).toBe(web.vaultDigest);

        vault.publish({ A: "2", B: "1", C: "1" });
        vault.requests = [];
        await zeeliVaultChangeWatchService.checkAll();
        expect(valueReads()).toHaveLength(1);
        expect(await pending()).toEqual({ [apps.fresh]: ["New App"], [apps.web]: ["Zeeli Vault variables"] });
        expect(await db.zeeliVaultLink.findUniqueOrThrow({ where: { environmentId } })).toMatchObject({
            latestVersion: 2,
            lastError: null,
            lastCheckedAt: expect.any(Date),
        });

        vault.requests = [];
        await zeeliVaultChangeWatchService.checkAll();
        expect(vault.requests).toEqual([`GET ${ENVIRONMENT_PATH}/state`]);

        await deploy(apps.web);
        expect(await pending()).toEqual({ [apps.fresh]: ["New App"] });
    });

    it("shows a changed selection as pending and hashes it on the next check", async () => {
        await zeeliVaultChangeWatchService.checkAll();
        await appVariablesService.saveVaultSelection(apps.worker, { vaultSelection: "ALL", vaultKeys: [] });
        expect((await pending())[apps.worker]).toEqual(["Zeeli Vault variables"]);

        vault.requests = [];
        await zeeliVaultChangeWatchService.checkAll();
        expect(valueReads()).toHaveLength(1);
        const worker = await ctx.getDataAccess().client.app.findUniqueOrThrow({ where: { id: apps.worker } });
        expect(worker).toMatchObject({ vaultDigestVersion: 1, vaultDigest: expect.any(String) });
    });

    it("hashes a selection fastploy.yaml changed, so deploying it leaves nothing pending", async () => {
        await zeeliVaultChangeWatchService.checkAll();
        await appService.save({ id: apps.worker, vaultKeys: ["B", "C"] }, false, undefined, { source: "stack" });
        await deploy(apps.worker);

        await zeeliVaultChangeWatchService.checkAll();
        expect(await pending()).toEqual({ [apps.fresh]: ["New App"] });
    });

    it("redeploys exactly the Apps whose values changed when the Environment asks for it", async () => {
        const db = ctx.getDataAccess().client;
        await zeeliVaultChangeWatchService.checkAll();
        await db.zeeliVaultLink.update({ where: { environmentId }, data: { autoDeploy: true } });
        const redeploy = vi.spyOn(appService, "buildAndDeploy").mockResolvedValue("deployment");

        vault.publish({ A: "1", B: "2", C: "1" });
        await zeeliVaultChangeWatchService.checkAll();

        expect(redeploy.mock.calls.map(([appId]) => appId).sort()).toEqual([apps.web, apps.worker].sort());
    });

    it("rolls back to the Vault version a Deployment read, and fails once Vault no longer has it", async () => {
        const db = ctx.getDataAccess().client;
        const first = await db.appDeployment.findFirstOrThrow({ where: { appId: apps.web } });
        vault.publish({ A: "2", B: "2", C: "2" });
        const current = await deploy(apps.web);
        expect(current.read).toMatchObject({ version: 2, values: { A: "2", B: "2", C: "2" } });

        const rollback = await deploy(apps.web, (deploymentId) =>
            db.$transaction((tx) =>
                appDeploymentService.reserveRetryInTransaction(tx, apps.web, first.id, deploymentId, ROLLBACK),
            ),
        );
        expect(rollback.read).toMatchObject({ version: 1, values: { A: "1", B: "1", C: "1" } });

        vault.versions.delete(1);
        const error = await deploy(apps.web, (deploymentId) =>
            db.$transaction((tx) =>
                appDeploymentService.reserveRetryInTransaction(tx, apps.web, first.id, deploymentId, ROLLBACK),
            ),
        ).catch((caught: unknown) => caught);
        expect(error).toBeInstanceOf(DeploymentFailedException);
        expect((error as Error).message).toBe(
            "Zeeli Vault version 1 is no longer retained. Deploy the current version instead.",
        );
    });

    it("fails a Deployment whose selected key Vault lacks", async () => {
        vault.publish({ A: "1", B: "1" });
        const error = await deploy(apps.cache).catch((caught: unknown) => caught);
        expect((error as Error).message).toBe("Zeeli Vault variables could not be read. These keys have no value: C");
    });

    it("shows a link Vault removed as disconnected", async () => {
        vault.linked = false;
        zeeliVaultAdapter.forgetTokens();
        await zeeliVaultChangeWatchService.checkAll();
        expect(await zeeliVaultLinkService.getView(organizationId, environmentId)).toMatchObject({
            disconnectedAt: expect.any(Date),
            lastError: "Zeeli Vault no longer has this link. Connect Zeeli Vault again.",
        });
    });
});

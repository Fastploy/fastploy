import { readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { type FakeServer, startFakeAgent } from "@/__tests__/fake-agent.utils";
import { createPrismaTestContext } from "@/__tests__/prisma-test.utils";
import agentWorkService from "@/server/compute/agent-work.service";
import serviceVariablesService from "@/server/deployments/service-variables.service";
import netConfigService from "@/server/runtime/net-config.service";
import { nodeWorkSignal } from "@/server/signals/node-work.signal";
import { type AgentNetConfig, netConfigZodModel } from "@/shared/agent-protocol/v1/net";
import { required } from "@/shared/utils/required.utils";

/** Fixed IDs, so the documents are the golden files the Agent's tests read (agent/internal/netstack/testdata/net). */
const ID = {
    production: "0e000000-0000-4000-8000-000000000001",
    preview: "0e000000-0000-4000-8000-000000000042",
    web: "0a000000-0000-4000-8000-000000000001",
    db: "0a000000-0000-4000-8000-000000000002",
    previewWeb: "0a000000-0000-4000-8000-000000000042",
    previewDb: "0a000000-0000-4000-8000-000000000043",
};
const GOLDEN = path.join(process.cwd(), "agent/internal/netstack/testdata/net");

/**
 * The document matches its golden file; UPDATE_GOLDEN=1 rewrites it, then format it with Biome. The takeover set's
 * Server IDs and wg0 addresses differ on every run, so the golden file holds none (the lease spec checks them).
 */
function golden(name: string, document: AgentNetConfig) {
    const file = path.join(GOLDEN, `${name}.json`);
    const stable = { ...document, servers: [] };
    if (process.env.UPDATE_GOLDEN === "1") writeFileSync(file, `${JSON.stringify(stable, null, 4)}\n`);
    expect(stable).toEqual(JSON.parse(readFileSync(file, "utf8")));
}

/** Each Environment's names, as the resolver answers them: name to App. */
function namesIn(document: AgentNetConfig, environment: string) {
    return Object.fromEntries(
        document.addresses
            .filter((entry) => entry.environment === environment)
            .flatMap((entry) => entry.names.map((name) => [name, entry.app])),
    );
}

/**
 * The network document against PostgreSQL: every App of the Compute gets a stable private address,
 * the same document goes to each Server, its names are scoped by Environment, its endpoints are the ready Replicas,
 * and the variables Apps already use (`${{web.HOST}}`, `db:5432`, `svc-<appId>`) name the same App.
 */
describe("the network documents", () => {
    const ctx = createPrismaTestContext("net-config");
    const db = () => ctx.getDataAccess().client;
    let fake: Awaited<ReturnType<typeof startFakeAgent>> | undefined;

    beforeEach(() => {
        vi.stubEnv("BETTER_AUTH_SECRET", "net-config-integration-secret");
        vi.stubEnv("FP_PLATFORM_DOMAIN", "fastploy.test");
        vi.stubEnv("FP_AGENT_GATEWAY_KEY", "net-config-integration-gateway-key-01");
    });
    afterEach(async () => {
        await fake?.close();
        vi.unstubAllEnvs();
    });

    /** Three Servers running the network document; production with web and db in a Stack. */
    async function seed() {
        fake = await startFakeAgent({ servers: 3, capabilities: ["net"] });
        const compute = await db().compute.findUniqueOrThrow({ where: { id: fake.computeId } });
        const project = await db().project.create({
            data: { name: "Network", organizationId: compute.organizationId },
        });
        const environment = (id: string, type: "PRODUCTION" | "PREVIEW") =>
            db().environment.create({
                data: {
                    id,
                    organizationId: compute.organizationId,
                    projectId: project.id,
                    computeId: compute.id,
                    name: type === "PRODUCTION" ? "Production" : "pr-42",
                    slug: type === "PRODUCTION" ? "production" : "pr-42",
                    type,
                },
            });
        const app = (id: string, environmentId: string, name: string, minute: number) =>
            db().app.create({
                data: {
                    id,
                    name,
                    projectId: project.id,
                    environmentId,
                    sourceType: "CONTAINER",
                    createdAt: new Date(Date.UTC(2026, 11, 7, 12, minute)),
                    appPorts: { create: [{ port: name === "db" ? 5432 : 8080 }] },
                    // Production's database is pooled and admits its web only.
                    ...(id === ID.db
                        ? {
                              appType: "POSTGRES",
                              connectionPooling: true,
                              inboundTraffic: "ENVIRONMENT_ONLY",
                              networkPolicyPeerAppIds: JSON.stringify([ID.web]),
                          }
                        : {}),
                },
            });
        const stack = async (environmentId: string, members: [string, string][]) => {
            const created = await db().stack.create({
                data: {
                    name: `Stack ${environmentId.slice(-2)}`,
                    environmentId,
                    projectId: project.id,
                    organizationId: compute.organizationId,
                },
            });
            for (const [serviceName, appId] of members)
                await db().stackMember.create({ data: { stackId: created.id, serviceName, appId } });
        };
        await environment(ID.production, "PRODUCTION");
        await app(ID.web, ID.production, "web", 1);
        await app(ID.db, ID.production, "db", 2);
        await stack(ID.production, [
            ["web", ID.web],
            ["db", ID.db],
        ]);
        const servers = fake.servers;
        const replica = (id: string, appId: string, environmentId: string, server: number, address: string) =>
            db().replica.create({
                data: { id, appId, environmentId, serverId: servers[server]?.id ?? "", address, ready: true },
            });
        await replica("r-web-1", ID.web, ID.production, 0, "10.42.0.4");
        await replica("r-web-2", ID.web, ID.production, 1, "10.42.2.3");
        await replica("r-db-1", ID.db, ID.production, 2, "10.42.4.2");
        return { servers, environment, app, stack, replica };
    }

    async function deliverAll(servers: { id: string }[]) {
        for (const { id } of servers) await agentWorkService.deliver(id);
    }

    const latestNet = (server: FakeServer | undefined) =>
        netConfigZodModel.parse(required(server).latest("net.config")?.payload);

    /** The Apps the variables Apps already use (`${{web.HOST}}`, `${{db.HOST}}:${{db.PORT}}`) name in the document. */
    async function referencedApps(document: AgentNetConfig, environmentId: string) {
        const names = namesIn(document, environmentId);
        const references = await serviceVariablesService.forReferences(
            serviceVariablesService.directory(environmentId),
            { WEB: "${{web.HOST}}", DB: "${{db.HOST}}:${{db.PORT}}" },
            {},
        );
        return {
            web: names[references.web?.HOST ?? ""],
            db: names[references.db?.HOST ?? ""],
            port: references.db?.PORT,
        };
    }

    it("sends each Server the Compute's document, with names scoped by Environment", async () => {
        const { servers, environment, app, stack, replica } = await seed();
        await deliverAll(servers);
        const [first, ...others] = servers.map((server) => required(server.latest("net.config")).payload);
        for (const other of others) expect(other).toEqual(first);
        const production = netConfigZodModel.parse(first);
        golden("production", production);
        expect(namesIn(production, ID.production)).toEqual({
            web: ID.web,
            [`svc-${ID.web}`]: ID.web,
            db: ID.db,
            [`svc-${ID.db}`]: ID.db,
            [`svc-pgb-${ID.db}`]: ID.db,
        });
        // The database admits its web only; its pooler's address is the one svc-pgb-<id> names.
        expect(production.isolation.apps.find(({ app }) => app === ID.db)).toMatchObject({
            inbound: "ENVIRONMENT_ONLY",
            outbound: "ALLOW_ALL",
            peers: [ID.web],
            pooler: { ports: [5432, 6543], database: 5432, public: null },
        });
        expect(production.isolation.members.map(({ address, app }) => [address, app])).toEqual([
            ["10.42.0.4", ID.web],
            ["10.42.2.3", ID.web],
            ["10.42.4.2", ID.db],
        ]);

        // A preview of the Stack: the same aliases, its own Apps; production keeps its addresses.
        await environment(ID.preview, "PREVIEW");
        await app(ID.previewWeb, ID.preview, "web", 3);
        await app(ID.previewDb, ID.preview, "db", 4);
        await stack(ID.preview, [
            ["web", ID.previewWeb],
            ["db", ID.previewDb],
        ]);
        await replica("r-pr-web-1", ID.previewWeb, ID.preview, 0, "10.42.0.9");
        await deliverAll(servers);
        const both = latestNet(servers[2]);
        golden("production-and-preview", both);
        expect(both.addresses.filter(({ environment }) => environment === ID.production)).toEqual(production.addresses);
        const preview = namesIn(both, ID.preview);
        expect(preview).toEqual({
            web: ID.previewWeb,
            [`svc-${ID.previewWeb}`]: ID.previewWeb,
            db: ID.previewDb,
            [`svc-${ID.previewDb}`]: ID.previewDb,
        });
        expect(preview[`svc-${ID.web}`]).toBeUndefined();

        // The variables Apps already use name the App the document gives that name.
        expect(await referencedApps(both, ID.production)).toEqual({ web: ID.web, db: ID.db, port: "5432" });
        expect(await referencedApps(both, ID.preview)).toEqual({ web: ID.previewWeb, db: ID.previewDb, port: "5432" });
    });

    it("opens a public database's port to the proxy, and leaves a MySQL's public port to the proxy too", async () => {
        const { servers } = await seed();
        const shop = "0a000000-0000-4000-8000-000000000003";
        await db().app.update({ where: { id: ID.db }, data: { publicDomain: "db.acme.fastploy.test" } });
        await db().app.create({
            data: {
                id: shop,
                name: "shop",
                projectId: (await db().app.findUniqueOrThrow({ where: { id: ID.db } })).projectId,
                environmentId: ID.production,
                sourceType: "CONTAINER",
                appType: "MYSQL",
                publicDomain: "shop.acme.fastploy.test",
                appPorts: { create: [{ port: 3306 }] },
                // The proxy's MySQL gate: no port the network translates.
                publicPorts: { create: [{ computeId: fake?.computeId ?? "", port: 3307, publicPort: 30306 }] },
            },
        });
        await deliverAll(servers);
        const document = netConfigZodModel.parse(servers[0]?.latest("net.config")?.payload);
        const rules = (app: string) => document.isolation.apps.find((entry) => entry.app === app);
        expect(rules(ID.db)).toMatchObject({ proxyPorts: [5432], pooler: { public: 6543 } });
        expect(rules(shop)).toMatchObject({ proxyPorts: [3306], ports: [] });
        expect(JSON.stringify(document)).not.toContain("30306");
    });

    it("keeps each App's address, and wakes the Servers only when the document changed", async () => {
        const { servers } = await seed();
        const publishNet = () => netConfigService.publish(required(fake).computeId);
        const publish = vi.spyOn(nodeWorkSignal, "publish").mockResolvedValue(undefined);
        onTestFinished(() => publish.mockRestore());
        await publishNet();
        expect(publish).toHaveBeenCalledTimes(3);
        await deliverAll(servers);
        const addresses = await db().privateAddress.findMany({ orderBy: { address: "asc" } });
        expect(addresses.map(({ appId, role, address }) => [appId, role, address])).toEqual([
            [ID.web, "APP", "10.43.0.1"],
            [ID.db, "APP", "10.43.0.2"],
            [ID.db, "POOLER", "10.43.0.3"],
        ]);
        publish.mockClear();
        await publishNet();
        expect(publish).not.toHaveBeenCalled();

        // An endpoint that is no longer ready leaves the document; the addresses stay.
        await db().replica.update({ where: { id: "r-web-2" }, data: { ready: false } });
        await publishNet();
        expect(publish).toHaveBeenCalledTimes(3);
        await deliverAll(servers);
        const document = latestNet(servers[0]);
        expect(document.addresses.find(({ app }) => app === ID.web)?.endpoints).toEqual(["10.42.0.4"]);
        expect(await db().privateAddress.count()).toBe(3);
        expect(required(servers[0]).documents("net.config")).toHaveLength(2);

        // The endpoint back puts the first document back, a revision the Servers applied before: it goes out again.
        await db().replica.update({ where: { id: "r-web-2" }, data: { ready: true } });
        await publishNet();
        await deliverAll(servers);
        const [first, , again] = required(servers[0]).documents("net.config");
        expect(again?.revision).toBe(first?.revision);
    });
});

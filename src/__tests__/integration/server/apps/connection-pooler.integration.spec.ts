import { createTestApp } from "@/__tests__/app-test.utils";
import { startFakeAgent } from "@/__tests__/fake-agent.utils";
import { createPrismaTestContext, createTestProjectAndEnvironment } from "@/__tests__/prisma-test.utils";
import connectionPoolerService, { POOLER_DRAIN_MS } from "@/server/apps/connection-pooler.service";
import { PGBOUNCER_IMAGE, poolerConfigHash, poolerHostname, poolerSpec } from "@/server/apps/connection-pooler.utils";
import agentWorkService from "@/server/compute/agent-work.service";
import netConfigService from "@/server/runtime/net-config.service";
import runtimeClient from "@/server/runtime/runtime-client";
import { runtimeSpecHash } from "@/server/runtime/runtime-spec.utils";
import workloadDesiredService from "@/server/runtime/workload-desired.service";
import type { SealedBundle } from "@/shared/agent-protocol/v1/artifacts";
import { netConfigZodModel } from "@/shared/agent-protocol/v1/net";
import { workloadsDesiredZodModel } from "@/shared/agent-protocol/v1/runtime";
import { MAX_STOP_GRACE_SECONDS } from "@/shared/model/stop-signal.model";
import { ResourceNameUtils } from "@/shared/utils/resource-name.utils";

const VARIABLES = { POSTGRES_USER: "shop", POSTGRES_PASSWORD: "shop-password", POSTGRES_DB: "shop" };

/**
 * A pooled PostgreSQL's pooler on the runtime against PostgreSQL: a Replica of role POOLER beside the
 * database, in its Server's workloads document with its own spec and configuration sealed to that Server, behind the
 * private name `svc-pgb-<appId>` once ready; a new configuration replaces it new-before-old, and the worker's pass
 * removes the poolers of Apps that stopped pooling and names the pooled databases without one.
 * connection-pooler.pgbouncer.integration.spec.ts runs that configuration in PgBouncer.
 */
describe("the pooler on the runtime", () => {
    const ctx = createPrismaTestContext("connection-pooler");
    const db = () => ctx.getDataAccess().client;

    let fake: Awaited<ReturnType<typeof startFakeAgent>> | undefined;

    beforeEach(() => {
        vi.stubEnv("BETTER_AUTH_SECRET", "connection-pooler-integration-secret");
        vi.stubEnv("FP_PLATFORM_DOMAIN", "fastploy.test");
        vi.stubEnv("FP_AGENT_GATEWAY_KEY", "connection-pooler-integration-gateway-key");
    });
    afterEach(async () => {
        await fake?.close();
        vi.unstubAllEnvs();
    });

    /** A pooled PostgreSQL whose database runs, ready, on the Compute's one Server. */
    async function seed() {
        fake = await startFakeAgent({ capabilities: ["workloads", "net"] });
        const [server] = fake.servers as [(typeof fake.servers)[0]];
        const compute = await db().compute.findUniqueOrThrow({ where: { id: fake.computeId } });
        const { project, environment } = await createTestProjectAndEnvironment(
            "Pooler",
            compute.organizationId,
            compute.id,
        );
        const stored = await db().app.create({
            data: {
                name: "db",
                appType: "POSTGRES",
                connectionPooling: true,
                projectId: project.id,
                environmentId: environment.id,
                sourceType: "CONTAINER",
                appPorts: { create: [{ port: 5432 }] },
            },
        });
        await db().replica.create({
            data: {
                id: "r-db-1",
                appId: stored.id,
                environmentId: environment.id,
                serverId: server.id,
                address: "10.42.0.2",
                ready: true,
            },
        });
        const app = (connectionPoolSize = 20) =>
            createTestApp({
                id: stored.id,
                appType: "POSTGRES",
                connectionPooling: true,
                connectionPoolSize,
                environmentId: environment.id,
                variables: VARIABLES,
                appPorts: [{ port: 5432 }],
            } as never);
        return { server, compute, app, environmentId: environment.id };
    }

    const poolers = (appId: string) =>
        db().replica.findMany({
            where: { appId, role: "POOLER" },
            orderBy: { createdAt: "asc" },
            include: { sealedArtifact: true },
        });

    it("runs PgBouncer beside the database with its own spec and sealed configuration", async () => {
        const { server, app } = await seed();
        await connectionPoolerService.reconcile(app());
        await connectionPoolerService.reconcile(app());

        const [pooler, ...rest] = await poolers(app().id);
        expect(rest).toEqual([]);
        expect(pooler).toMatchObject({ serverId: server.id, desiredState: "RUN" });
        expect(pooler?.sealedArtifact?.serverId).toBe(server.id);

        await agentWorkService.deliver(server.id);
        const document = workloadsDesiredZodModel.parse(server.latest("workloads.desired")?.payload);
        expect(document.replicas).toMatchObject([
            {
                id: pooler?.id,
                app: app().id,
                role: "POOLER",
                state: "RUN",
                spec: {
                    image: PGBOUNCER_IMAGE,
                    sealed: pooler?.sealedArtifact?.hash,
                    user: { uid: 998, gid: 996 },
                    stopSignal: "SIGTERM",
                    gracePeriodSeconds: MAX_STOP_GRACE_SECONDS,
                },
            },
        ]);

        // Only this Server opens its configuration: both pool modes and PgBouncer's own password, nothing else.
        const bundle = JSON.parse(
            server.identity.open(Buffer.from(pooler?.sealedArtifact?.sealed ?? [])).toString(),
        ) as SealedBundle;
        expect(bundle.files.map(({ path, mode }) => [path, mode])).toEqual([
            ["/etc/pgbouncer/transaction.ini", 0o400],
            ["/etc/pgbouncer/session.ini", 0o400],
            ["/etc/pgbouncer/userlist.txt", 0o400],
        ]);
        const transaction = Buffer.from(bundle.files[0]?.content ?? "", "base64").toString();
        expect(transaction).toContain(`* = host=${ResourceNameUtils.toPrivateDomain(app().id)} port=5432`);
        expect(transaction).toContain("pool_mode = transaction");
        expect(JSON.stringify(bundle)).not.toContain(VARIABLES.POSTGRES_PASSWORD);
    });

    it("answers on svc-pgb-<appId> once ready, as a pooler member of the network", async () => {
        const { compute, app } = await seed();
        await connectionPoolerService.reconcile(app());
        const [pooler] = await poolers(app().id);
        const poolerAddress = async () => {
            const plan = netConfigZodModel.parse((await netConfigService.desiredFor(compute.id)).document);
            const address = plan.addresses.find(({ names }) => names.includes(poolerHostname(app().id).toLowerCase()));
            return { address, members: plan.isolation.members };
        };
        expect((await poolerAddress()).address?.endpoints).toEqual([]);

        await db().replica.update({ where: { id: pooler?.id }, data: { address: "10.42.0.3", ready: true } });
        const { address, members } = await poolerAddress();
        expect(address?.endpoints).toEqual(["10.42.0.3"]);
        expect(members).toContainEqual(expect.objectContaining({ address: "10.42.0.3", role: "POOLER" }));
        expect(members).toContainEqual(expect.objectContaining({ address: "10.42.0.2", role: "APP" }));
    });

    it("replaces a pooler new-before-old when its configuration changes", async () => {
        const { app } = await seed();
        await connectionPoolerService.reconcile(app());
        const [old] = await poolers(app().id);
        await db().replica.update({ where: { id: old?.id }, data: { ready: true } });

        await connectionPoolerService.reconcile(app(40));
        const [, replacement] = await poolers(app().id);
        expect(replacement?.configHash).not.toBe(old?.configHash);
        // The old one serves until the new one is ready.
        expect((await poolers(app().id)).map(({ desiredState }) => desiredState)).toEqual(["RUN", "RUN"]);

        await db().replica.update({ where: { id: replacement?.id }, data: { ready: true } });
        const now = new Date();
        await connectionPoolerService.settle(app().id, now);
        expect((await poolers(app().id)).map(({ id, desiredState }) => [id, desiredState])).toEqual([
            [old?.id, "DRAIN"],
            [replacement?.id, "RUN"],
        ]);
        await connectionPoolerService.settle(app().id, new Date(now.getTime() + POOLER_DRAIN_MS - 1));
        expect(await poolers(app().id)).toHaveLength(2);
        await connectionPoolerService.settle(app().id, new Date(now.getTime() + POOLER_DRAIN_MS));
        expect((await poolers(app().id)).map(({ id }) => id)).toEqual([replacement?.id]);
    });

    it("replaces a pooler at the worker's next pass once a release changed its spec", async () => {
        const { app } = await seed();
        await connectionPoolerService.reconcile(app());
        const [old] = await poolers(app().id);
        const spec = { ...poolerSpec(), gracePeriodSeconds: 30 };
        await db().replica.update({
            where: { id: old?.id },
            data: {
                ready: true,
                runtimeSpecHash: await workloadDesiredService.keepSpec(spec),
                configHash: poolerConfigHash(spec, {}),
            },
        });

        expect(await connectionPoolerService.tidy()).toEqual([app().id]);
        await connectionPoolerService.reconcile(app());
        const [, replacement, ...rest] = await poolers(app().id);
        expect(rest).toEqual([]);
        expect(replacement).toMatchObject({ desiredState: "RUN", runtimeSpecHash: runtimeSpecHash(poolerSpec()) });
        expect(await connectionPoolerService.tidy()).toEqual([]);
    });

    it("waits for the database, and the worker's pass starts and removes poolers", async () => {
        const { server, app, environmentId } = await seed();
        await db().replica.update({ where: { id: "r-db-1" }, data: { desiredState: "STOP" } });
        await connectionPoolerService.reconcile(app());
        expect(await poolers(app().id)).toEqual([]);
        expect(await connectionPoolerService.tidy()).toEqual([]);

        await db().replica.update({ where: { id: "r-db-1" }, data: { desiredState: "RUN" } });
        expect(await connectionPoolerService.tidy()).toEqual([app().id]);
        await connectionPoolerService.reconcile(app());
        expect(await connectionPoolerService.tidy()).toEqual([]);
        await agentWorkService.deliver(server.id);
        expect(workloadsDesiredZodModel.parse(server.latest("workloads.desired")?.payload).replicas).toHaveLength(1);

        // Pooling turned off without a reconcile: the pass removes the pooler, and its Server's document drops it.
        await db().app.update({ where: { id: app().id }, data: { connectionPooling: false } });
        await connectionPoolerService.tidy();
        expect(await poolers(app().id)).toEqual([]);
        await agentWorkService.deliver(server.id);
        expect(workloadsDesiredZodModel.parse(server.latest("workloads.desired")?.payload).replicas).toEqual([]);

        await db().app.update({ where: { id: app().id }, data: { connectionPooling: true } });
        await connectionPoolerService.reconcile(app());
        await connectionPoolerService.remove(app().id, environmentId);
        expect(await poolers(app().id)).toEqual([]);
    });

    it("is not one of its database's live Replicas", async () => {
        const { app } = await seed();
        await connectionPoolerService.reconcile(app());
        expect(await db().replica.count({ where: { appId: app().id } })).toBe(2);
        expect((await runtimeClient.liveReplicas(app().id)).map(({ id }) => id)).toEqual(["r-db-1"]);
    });
});

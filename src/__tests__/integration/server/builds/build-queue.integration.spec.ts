import { type FakeServer, startFakeAgent } from "@/__tests__/fake-agent.utils";
import { createPrismaTestContext } from "@/__tests__/prisma-test.utils";
import buildQueueService from "@/server/builds/build-queue.service";
import agentWorkService from "@/server/compute/agent-work.service";
import computeSettingService from "@/server/compute/compute-setting.service";
import { ParamService } from "@/server/platform/param.service";
import { closeListenConnection } from "@/server/signals/notify";
import { CryptoUtils } from "@/server/utils/crypto.utils";
import type { AgentWorkItem } from "@/shared/agent-protocol/v1";
import { type AgentBuildRun, buildSecretsZodModel } from "@/shared/agent-protocol/v1/builds";
import { AGENT_CAPABILITIES, type AgentCapability } from "@/shared/agent-protocol/v1/capabilities";
import { required } from "@/shared/utils/required.utils";

const REGISTRY = "10.192.0.1:5000";
const COMMIT = "e68016c9c677afe5e50f079d284f98b70465104f";
const DIGEST = `sha256:${"a".repeat(64)}`;
const FINGERPRINT = "c".repeat(64);
const INTERRUPTED = "The Agent stopped while it ran this item, so it did not run it again.";
const GB = 1024 ** 3;

type BuildRunItem = AgentWorkItem & { payload: AgentBuildRun };

/**
 * The build queue against PostgreSQL and the FakeAgent: each Deployment's build waits on its row, goes to
 * a Server with a slot as a `build.run` item whose secrets are sealed to that Server, and ends as the Agent's result
 * says. Lost builds go back to the queue; a cancelled one stops on its Server; none starts while the registry collects.
 */
describe("the build queue on the runtime", () => {
    const ctx = createPrismaTestContext("build-queue");
    const db = () => ctx.getDataAccess().client;
    let fake: Awaited<ReturnType<typeof startFakeAgent>> | undefined;
    /** The tags the registry Server's Agent was asked to take off their images. */
    const untagged: string[] = [];
    let sequence = 0;

    afterAll(async () => {
        await closeListenConnection();
    });
    beforeEach(() => {
        untagged.length = 0;
        vi.stubEnv("BETTER_AUTH_SECRET", "build-queue-integration-secret");
        vi.stubEnv("FP_PLATFORM_DOMAIN", "fastploy.test");
        vi.stubEnv("FP_AGENT_GATEWAY_KEY", "build-queue-integration-gateway-key-1");
    });
    afterEach(async () => {
        await fake?.close();
        vi.unstubAllEnvs();
    });

    /** Two Servers open to Apps, the first with more free memory, and an App that builds from a private repository. */
    async function seed(
        roles: string[][] = [["general"], ["general"]],
        capabilities: readonly AgentCapability[] = AGENT_CAPABILITIES,
    ) {
        fake = await startFakeAgent({ servers: roles.length, capabilities });
        const { computeId, servers } = fake;
        for (const [index, server] of servers.entries())
            await db().computeNode.update({
                where: { id: server.id },
                data: { memoryBytes: BigInt((8 - index) * GB), roles: roles[index] },
            });
        const [storesImages] = servers as [FakeServer];
        await db().computeCredential.create({
            data: {
                computeId,
                consumer: "REGISTRY",
                subject: "registry",
                serverId: storesImages.id,
                prefix: "registry/",
                scoping: "KEY",
                storageRevision: "test",
                encryptedCredential: CryptoUtils.encrypt("{}"),
            },
        });
        storesImages.registry = async ({ method, path }) => {
            if (method !== "DELETE") return new Response(null, { status: 405 });
            untagged.push(path);
            return new Response(null, { status: 202 });
        };
        const compute = await db().compute.update({ where: { id: computeId }, data: { registryHost: REGISTRY } });
        const project = await db().project.create({ data: { name: "shop", organizationId: compute.organizationId } });
        const environment = await db().environment.create({
            data: {
                id: crypto.randomUUID(),
                organizationId: compute.organizationId,
                projectId: project.id,
                computeId,
                name: "production",
                slug: "production",
                type: "PRODUCTION",
            },
        });
        const app = await db().app.create({
            data: {
                name: "web",
                projectId: project.id,
                environmentId: environment.id,
                appType: "APP",
                sourceType: "GIT",
            },
        });
        return { computeId, servers, app, organizationId: compute.organizationId };
    }

    async function queue(seeded: Awaited<ReturnType<typeof seed>>, name: string) {
        const deployment = await db().appDeployment.create({
            data: {
                id: crypto.randomUUID(),
                appId: seeded.app.id,
                sequence: ++sequence,
                forceBuild: false,
                trigger: "MANUAL",
                status: "BUILDING",
            },
        });
        await buildQueueService.enqueue(deployment.id, seeded.computeId, {
            name,
            method: "DOCKERFILE",
            fingerprint: FINGERPRINT,
            plan: {
                organizationId: seeded.organizationId,
                git: { url: "https://github.com/acme/web.git", branch: "main", commit: COMMIT },
                source: { sourceType: "GIT", gitUsername: "acme", gitToken: "ghp_secret_token" },
                prepare: null,
                script: "set -eu\nexec buildctl-daemonless.sh build",
                variables: { NPM_TOKEN: "npm_secret_value" },
            },
        });
        return deployment.id;
    }

    /** The Agent's progress once the build's clone started: a RUNNING result with nothing set yet. */
    async function started(server: FakeServer, item: AgentWorkItem | undefined) {
        await server.sendResult({
            workId: required(item).id,
            attempt: 1,
            state: "RUNNING",
            output: null,
            error: null,
            data: { digest: null, step: null, exitCode: null, oomKilled: false, timedOut: false, cancelled: false },
        });
    }

    const row = (id: string) => db().appDeployment.findUniqueOrThrow({ where: { id } });
    const runs = (server: FakeServer) => server.operations("build.run") as BuildRunItem[];

    async function end(
        server: FakeServer,
        item: AgentWorkItem,
        end: { state: "SUCCEEDED" | "FAILED"; error?: string; cancelled?: boolean },
    ) {
        const succeeded = end.state === "SUCCEEDED";
        return server.sendResult({
            workId: item.id,
            attempt: 1,
            state: end.state,
            output: null,
            error: succeeded ? null : (end.error ?? "The build exited with code 1."),
            data:
                end.error === INTERRUPTED
                    ? null
                    : {
                          digest: succeeded ? DIGEST : null,
                          step: "build",
                          exitCode: succeeded ? 0 : 1,
                          oomKilled: false,
                          timedOut: false,
                          cancelled: end.cancelled ?? false,
                      },
        });
    }

    it("runs one build at a time on the Server with the most free memory, its secrets sealed to that Server", async () => {
        const seeded = await seed();
        const [first, second] = seeded.servers as [FakeServer, FakeServer];
        const one = await queue(seeded, "b000000000001");
        const two = await queue(seeded, "b000000000002");

        expect(await row(one)).toMatchObject({ buildState: "ASSIGNED", buildServerId: first.id, buildAttempts: 1 });
        expect(await row(two)).toMatchObject({ buildState: "QUEUED", buildServerId: null });

        await agentWorkService.deliver(first.id);
        await agentWorkService.deliver(second.id);
        const [item] = runs(first);
        expect(runs(second)).toEqual([]);
        expect(item?.payload).toMatchObject({
            id: "b000000000001",
            app: seeded.app.id,
            git: { url: "https://github.com/acme/web.git", branch: "main", commit: COMMIT },
            registry: REGISTRY,
            script: "set -eu\nexec buildctl-daemonless.sh build",
        });
        const sealed = Buffer.from(item?.payload.sealed ?? "", "base64");
        const secrets = buildSecretsZodModel.parse(JSON.parse(first.identity.open(sealed).toString()));
        expect(secrets).toMatchObject({
            variables: [{ name: "NPM_TOKEN", value: "npm_secret_value" }],
            git: { username: "acme", password: "ghp_secret_token", privateKey: null },
            registry: {
                host: REGISTRY,
                username: expect.stringMatching(
                    new RegExp(`^build/${seeded.app.id}/b000000000001/1/${FINGERPRINT}/\\d+$`),
                ),
            },
        });
        expect(JSON.stringify(item)).not.toMatch(/npm_secret_value|ghp_secret_token/);
        expect(await row(one)).toMatchObject({ buildState: "ASSIGNED" });
        await started(first, item);
        expect(await row(one)).toMatchObject({ buildState: "RUNNING", buildStartedAt: expect.any(Date) });

        await end(first, required(item), { state: "SUCCEEDED" });

        expect(await row(one)).toMatchObject({ buildState: "SUCCEEDED", buildDigest: DIGEST, buildPayload: null });
        expect(await row(two)).toMatchObject({ buildState: "ASSIGNED", buildServerId: first.id });
    });

    it("runs one build on each Build Server at once, and none on the Servers for Apps", async () => {
        const seeded = await seed([["general"], ["build"], ["build"]]);
        const [general, builder1, builder2] = seeded.servers as [FakeServer, FakeServer, FakeServer];
        const ids = [
            await queue(seeded, "b000000000011"),
            await queue(seeded, "b000000000012"),
            await queue(seeded, "b000000000013"),
        ];

        const rows = await Promise.all(ids.map(row));
        expect(rows.map(({ buildState }) => buildState)).toEqual(["ASSIGNED", "ASSIGNED", "QUEUED"]);
        expect(rows.flatMap(({ buildServerId }) => (buildServerId ? [buildServerId] : [])).sort()).toEqual(
            [builder1.id, builder2.id].sort(),
        );
        expect(rows.map(({ buildServerId }) => buildServerId)).not.toContain(general.id);
        await agentWorkService.deliver(builder1.id);
        // A Build Server runs no Apps, so the build gets all of it.
        expect(runs(builder1)[0]?.payload.resources).toMatchObject({ cpuLimitMillis: null, memoryLimitBytes: null });
    });

    it("runs builds only on the Server the build settings name", async () => {
        const seeded = await seed();
        const [, second] = seeded.servers as [FakeServer, FakeServer];
        const pinned = await db().computeNode.findUniqueOrThrow({ where: { id: second.id } });
        await computeSettingService.save(seeded.computeId, ParamService.BUILD_SERVER, pinned.name);

        const one = await queue(seeded, "b000000000021");

        expect(await row(one)).toMatchObject({ buildState: "ASSIGNED", buildServerId: second.id });
    });

    it("hands a build whose Agent stopped to a Server again, and fails it after three attempts", async () => {
        const seeded = await seed([["general"]]);
        const [server] = seeded.servers as [FakeServer];
        const one = await queue(seeded, "b000000000031");

        for (let attempt = 1; attempt <= 3; attempt++) {
            expect(await row(one)).toMatchObject({ buildState: "ASSIGNED", buildAttempts: attempt });
            await agentWorkService.deliver(server.id);
            const item = runs(server).at(-1);
            // Each attempt is its own item, never the journalled answer of the one before.
            expect(runs(server)).toHaveLength(attempt);
            // The registry refuses the credential of an attempt that ended.
            const sealed = Buffer.from(item?.payload.sealed ?? "", "base64");
            const { registry } = buildSecretsZodModel.parse(JSON.parse(server.identity.open(sealed).toString()));
            expect(registry.username).toContain(`/b000000000031/${attempt}/${FINGERPRINT}/`);
            await end(server, required(item), { state: "FAILED", error: INTERRUPTED });
        }

        expect(await row(one)).toMatchObject({ buildState: "FAILED", buildError: INTERRUPTED, buildAttempts: 3 });
        // The registry takes a build's tag once, and a lost attempt may have made it.
        const tag = `v2/${seeded.app.id}/manifests/b000000000031`;
        expect(untagged).toEqual([tag, tag]);
    });

    it("keeps a lost build queued until the registry forgot its image", async () => {
        const seeded = await seed([["general"]]);
        const [server] = seeded.servers as [FakeServer];
        const one = await queue(seeded, "b000000000032");
        await agentWorkService.deliver(server.id);
        const registry = server.registry;
        server.registry = async () => new Response(null, { status: 503 });
        const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);

        await end(server, required(runs(server)[0]), { state: "FAILED", error: INTERRUPTED });

        expect(await row(one)).toMatchObject({ buildState: "QUEUED" });
        expect(warn).toHaveBeenCalled();
        warn.mockRestore();
        server.registry = registry;
        await buildQueueService.sweep();
        expect(await row(one)).toMatchObject({ buildState: "ASSIGNED", buildAttempts: 2 });
    });

    it("hands a build lost during another turn out only once the registry forgot its image", async () => {
        const seeded = await seed([["general"]]);
        const [server] = seeded.servers as [FakeServer];
        const lost = await queue(seeded, "b000000000034");
        await db().appDeployment.update({ where: { id: lost }, data: { buildServerId: null } });
        // The turn looked for lost builds before this one went back to the queue.
        const findMany = vi.spyOn(db().appDeployment, "findMany").mockImplementationOnce((async () => {
            await db().appDeployment.update({ where: { id: lost }, data: { buildState: "QUEUED" } });
            return [];
        }) as never);

        await buildQueueService.assign(seeded.computeId);

        findMany.mockRestore();
        expect(await row(lost)).toMatchObject({ buildState: "QUEUED", buildAttempts: 1 });
        expect(untagged).toEqual([]);
        await buildQueueService.assign(seeded.computeId);
        expect(untagged).toEqual([`v2/${seeded.app.id}/manifests/b000000000034`]);
        expect(await row(lost)).toMatchObject({ buildState: "ASSIGNED", buildServerId: server.id, buildAttempts: 2 });
    });

    it("hands no build out while an Agent can't confine it to its own image", async () => {
        const seeded = await seed(
            [["general"]],
            AGENT_CAPABILITIES.filter((capability) => capability !== "builds.scoped"),
        );

        const one = await queue(seeded, "b000000000033");

        expect(await row(one)).toMatchObject({ buildState: "QUEUED" });
    });

    it("cancels a queued build at once, and asks the Server to stop a running one", async () => {
        const seeded = await seed([["general"]]);
        const [server] = seeded.servers as [FakeServer];
        const running = await queue(seeded, "b000000000041");
        const queued = await queue(seeded, "b000000000042");
        await agentWorkService.deliver(server.id);

        await buildQueueService.cancel(queued);
        expect(await row(queued)).toMatchObject({ buildState: "CANCELLED", buildPlan: null });

        await buildQueueService.cancel(running);
        await agentWorkService.deliver(server.id);
        expect(server.operations("build.cancel").map(({ payload }) => payload)).toEqual([{ id: "b000000000041" }]);
        await end(server, required(runs(server)[0]), {
            state: "FAILED",
            error: "The build was cancelled.",
            cancelled: true,
        });

        expect(await row(running)).toMatchObject({ buildState: "CANCELLED" });
        // An interrupted build someone cancelled is not handed out again.
        expect(await row(queued)).toMatchObject({ buildState: "CANCELLED" });
    });

    it("starts no build while the Compute's registry collects garbage, and starts it on the next sweep after", async () => {
        const seeded = await seed([["general"]]);
        await db().compute.update({
            where: { id: seeded.computeId },
            data: { registryCollectRequestedAt: new Date() },
        });
        const one = await queue(seeded, "b000000000051");

        await buildQueueService.sweep();
        expect(await row(one)).toMatchObject({ buildState: "QUEUED" });

        await db().compute.update({ where: { id: seeded.computeId }, data: { registryCollectRequestedAt: null } });
        await buildQueueService.sweep();
        expect(await row(one)).toMatchObject({ buildState: "ASSIGNED" });
    });

    it("fails a build that waited past the build limit for a Server", async () => {
        const seeded = await seed([["general"]]);
        const [server] = seeded.servers as [FakeServer];
        await db().computeNode.update({ where: { id: server.id }, data: { status: "DRAINING" } });
        const one = await queue(seeded, "b000000000061");

        await buildQueueService.sweep(new Date(Date.now() + 241 * 60_000));

        expect(await row(one)).toMatchObject({
            buildState: "FAILED",
            buildError: expect.stringMatching(/^The build waited 240 minutes for a Server and never started\./),
        });
    });

    it("lists the other builds' logs past one whose plan can't be read", async () => {
        const logged = vi.spyOn(console, "error").mockImplementation(() => undefined);
        const seeded = await seed([["general", "build"], ["build"]]);
        const servers = seeded.servers as FakeServer[];
        const one = await queue(seeded, "b000000000081");
        const two = await queue(seeded, "b000000000082");
        for (const server of servers) {
            await agentWorkService.deliver(server.id);
            for (const run of runs(server)) await started(server, run);
        }
        expect(await buildQueueService.logged()).toHaveLength(2);
        await db().appDeployment.update({ where: { id: one }, data: { buildPlan: "unreadable" } });

        expect((await buildQueueService.logged()).map(({ id }) => id)).toEqual([two]);
        expect(logged).toHaveBeenCalledOnce();
        logged.mockRestore();
    });

    it("lists a build's log with the values it hides until its Deployment heard how it ended", async () => {
        const seeded = await seed([["general"]]);
        const [server] = seeded.servers as [FakeServer];
        const one = await queue(seeded, "b000000000071");
        await agentWorkService.deliver(server.id);
        expect(await buildQueueService.logged()).toEqual([]);
        await started(server, runs(server)[0]);

        const sealed = Buffer.from(runs(server)[0]?.payload.sealed ?? "", "base64");
        const { registry } = buildSecretsZodModel.parse(JSON.parse(server.identity.open(sealed).toString()));
        const [logged] = await buildQueueService.logged();
        expect(logged?.id).toBe(one);
        expect(logged?.values).toEqual(
            expect.arrayContaining([
                "npm_secret_value",
                "ghp_secret_token",
                registry.password,
                // As the build's Docker configuration holds it.
                Buffer.from(`${registry.username}:${registry.password}`).toString("base64"),
            ]),
        );
        await end(server, required(runs(server)[0]), { state: "SUCCEEDED" });
        expect((await buildQueueService.unhandled()).map(({ id }) => id)).toEqual([one]);
        await buildQueueService.recordLogged(one, "t1", true);

        expect(await buildQueueService.markHandled(one)).toBe(true);
        expect(await buildQueueService.markHandled(one)).toBe(false);
        expect(await row(one)).toMatchObject({ buildPlan: null, buildHandledAt: expect.any(Date) });
        expect(await buildQueueService.logged()).toEqual([]);
    });
});

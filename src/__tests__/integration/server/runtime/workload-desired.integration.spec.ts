import { createHash } from "node:crypto";
import { protocolV1Fixture } from "@/__tests__/agent-protocol.utils";
import { createTestApp } from "@/__tests__/app-test.utils";
import { startFakeAgent } from "@/__tests__/fake-agent.utils";
import { createPrismaTestContext, createTestProjectAndEnvironment } from "@/__tests__/prisma-test.utils";
import { ownTlsSpec } from "@/server/apps/public-database.utils";
import { AgeSealUtils } from "@/server/compute/age-seal.utils";
import agentWorkService from "@/server/compute/agent-work.service";
import { appRuntimeSpec } from "@/server/runtime/runtime-spec.utils";
import sealedArtifactService from "@/server/runtime/sealed-artifact.service";
import serverLeaseService from "@/server/runtime/server-lease.service";
import workloadDesiredService from "@/server/runtime/workload-desired.service";
import { nodeWorkSignal } from "@/server/signals/node-work.signal";
import { CryptoUtils } from "@/server/utils/crypto.utils";
import type { SealedBundle } from "@/shared/agent-protocol/v1/artifacts";
import { type AgentWorkloadsDesired, workloadsDesiredZodModel } from "@/shared/agent-protocol/v1/runtime";

const IMAGE = `redis:8@sha256:${"e".repeat(64)}`;
const bundle = protocolV1Fixture<SealedBundle>("sealed-bundle.json");

/** The revision of a document whose one served certificate has this fingerprint, hashed from its bytes. */
function revisionOf(document: AgentWorkloadsDesired, fingerprint: string) {
    const { generation, ...content } = structuredClone(document);
    for (const { spec } of content.replicas) if (spec.certificate) spec.certificate.sealedKey = fingerprint;
    const sha256 = (text: string) => `sha256:${createHash("sha256").update(text).digest("hex")}`;
    return sha256(`${sha256(JSON.stringify(content))}#${generation}`);
}

/**
 * Each Server's workloads document against PostgreSQL: made from its Replica rows, the Deployments' specs
 * and the bundles sealed to it, a new revision only when the document changed, and the Server woken through
 * `fastploy_node_work` only then. The worker's delivery hands each revision to the FakeAgent, which applies it.
 */
describe("the workloads documents", () => {
    const ctx = createPrismaTestContext("workload-desired");
    const db = () => ctx.getDataAccess().client;

    let fake: Awaited<ReturnType<typeof startFakeAgent>> | undefined;

    beforeEach(() => {
        vi.stubEnv("BETTER_AUTH_SECRET", "workload-desired-integration-secret");
        vi.stubEnv("FP_PLATFORM_DOMAIN", "fastploy.test");
        vi.stubEnv("FP_AGENT_GATEWAY_KEY", "workload-desired-integration-gateway-key-1");
    });
    afterEach(async () => {
        await fake?.close();
        vi.unstubAllEnvs();
    });

    /** A Server whose Agent runs workloads, with a Redis App deployed (its spec kept and its bundle sealed). */
    async function seed() {
        fake = await startFakeAgent({ capabilities: ["workloads"] });
        const [server] = fake.servers as [(typeof fake.servers)[0]];
        const compute = await db().compute.findUniqueOrThrow({ where: { id: fake.computeId } });
        const { project, environment } = await createTestProjectAndEnvironment(
            "Workloads",
            compute.organizationId,
            compute.id,
        );
        const app = await db().app.create({
            data: { name: "cache", projectId: project.id, environmentId: environment.id, sourceType: "CONTAINER" },
        });
        const deploy = async () => {
            const deployment = await db().appDeployment.create({
                data: {
                    id: crypto.randomUUID(),
                    appId: app.id,
                    encryptedApp: "unused",
                    forceBuild: false,
                    trigger: "deploy",
                },
            });
            await sealedArtifactService.sealDeployment(deployment.id, compute.id, bundle);
            const spec = appRuntimeSpec(
                createTestApp({
                    appType: "REDIS",
                    entrypoint: "redis-server",
                    startCommand: "--requirepass $(REDIS_PASSWORD)",
                    appPorts: [{ port: 6379 }],
                } as never),
                IMAGE,
            );
            return {
                deploymentId: deployment.id,
                specHash: await workloadDesiredService.saveSpec(deployment.id, spec),
            };
        };
        return { server, serverId: server.id, app, environment, deploy };
    }

    const workloadsItems = async (serverId: string) =>
        (await agentWorkService.pending(serverId)).filter(({ kind }) => kind === "workloads.desired");

    it("keeps each distinct spec once, encrypted", async () => {
        const { deploy } = await seed();
        const first = await deploy();
        const second = await deploy();
        expect(second.specHash).toBe(first.specHash);
        const rows = await db().runtimeSpec.findMany({ where: { specHash: first.specHash } });
        expect(rows).toHaveLength(1);
        expect(rows[0]?.encryptedSpec).not.toContain("REDIS_PASSWORD");
        expect(await workloadDesiredService.specOf(second.deploymentId)).toMatchObject({
            command: ["redis-server"],
            args: ["--requirepass", "$(REDIS_PASSWORD)"],
        });
    });

    it("sends a Server a new revision only when its document changed", async () => {
        const { server, serverId, app, environment, deploy } = await seed();
        const publish = vi.spyOn(nodeWorkSignal, "publish").mockResolvedValue(undefined);
        onTestFinished(() => publish.mockRestore());
        expect(await workloadsItems(serverId)).toEqual([]);

        const { deploymentId } = await deploy();
        await db().replica.create({
            data: { id: "r-cache-1", appId: app.id, environmentId: environment.id, deploymentId, serverId },
        });
        workloadDesiredService.publish([serverId]);
        expect(publish).toHaveBeenCalledExactlyOnceWith({ nodeId: serverId });

        // The worker, woken, hands the revision to the Agent, which keeps it.
        await agentWorkService.deliver(serverId);
        const [item, ...rest] = server.documents("workloads.desired");
        expect(rest).toEqual([]);
        const sealed = await db().sealedArtifact.findUniqueOrThrow({
            where: { deploymentId_serverId: { deploymentId, serverId } },
        });
        expect(workloadsDesiredZodModel.parse(item?.payload).replicas).toMatchObject([
            {
                id: "r-cache-1",
                app: app.id,
                environment: environment.id,
                priority: "PRODUCTION",
                state: "RUN",
                // The App names Docker Hub's short name; the Server is sent the full one containerd pulls.
                spec: {
                    image: `docker.io/library/${IMAGE}`,
                    sealed: sealed.hash,
                    command: ["redis-server"],
                    args: ["--requirepass", "$(REDIS_PASSWORD)"],
                },
            },
        ]);
        expect(await workloadsItems(serverId)).toEqual([]);
        // Woken again with nothing changed, it makes no second one.
        await agentWorkService.deliver(serverId);
        expect(server.documents("workloads.desired")).toHaveLength(1);
        publish.mockClear();

        await db().replica.update({ where: { id: "r-cache-1" }, data: { desiredState: "STOP" } });
        workloadDesiredService.publish([serverId]);
        expect(publish).toHaveBeenCalledExactlyOnceWith({ nodeId: serverId });
        await agentWorkService.deliver(serverId);
        const next = server.latest("workloads.desired");
        expect(next?.revision).not.toBe(item?.revision);
        expect(workloadsDesiredZodModel.parse(next?.payload).replicas[0]?.state).toBe("STOP");

        // Once the Replica is gone, an empty document stops what the Server ran.
        await db().replica.delete({ where: { id: "r-cache-1" } });
        await agentWorkService.deliver(serverId);
        expect(server.latest("workloads.desired")?.payload).toEqual({
            generation: expect.any(Number),
            replicas: [],
            ownership: [],
            cronJobs: [],
        });
        expect(server.documents("workloads.desired")).toHaveLength(3);
        // Each new document comes at a higher generation.
        const generations = server
            .documents("workloads.desired")
            .map(({ payload }) => workloadsDesiredZodModel.parse(payload).generation);
        expect(generations).toEqual(generations.toSorted((a, b) => a - b));
        expect(new Set(generations).size).toBe(3);
    });

    it("gives a public MySQL the Compute's certificate for its name, sealed to the Server, and the renewed one after", async () => {
        const { server, serverId, environment } = await seed();
        const compute = await db().compute.findUniqueOrThrow({ where: { id: fake?.computeId ?? "" } });
        const app = await db().app.create({
            data: {
                name: "shop",
                projectId: environment.projectId,
                environmentId: environment.id,
                sourceType: "CONTAINER",
                appType: "MYSQL",
                publicDomain: "shop.c1.fastploy.test",
            },
        });
        const deployment = await db().appDeployment.create({
            data: {
                id: crypto.randomUUID(),
                appId: app.id,
                encryptedApp: "unused",
                forceBuild: false,
                trigger: "deploy",
            },
        });
        await sealedArtifactService.sealDeployment(deployment.id, compute.id, bundle);
        const base = appRuntimeSpec(createTestApp({ appType: "MYSQL", appPorts: [{ port: 3306 }] } as never), IMAGE);
        const specHash = await workloadDesiredService.saveSpec(
            deployment.id,
            ownTlsSpec(base, { appType: "MYSQL", publicDomain: app.publicDomain }),
        );
        await db().replica.create({
            data: {
                id: "r-shop-1",
                appId: app.id,
                environmentId: environment.id,
                deploymentId: deployment.id,
                serverId,
            },
        });

        // No certificate issued yet: the Replica could not start as its spec says, so the Server gets none of it.
        expect((await workloadDesiredService.desiredFor(serverId)).document().replicas).toEqual([]);

        const delegation = await db().acmeDelegation.create({
            data: {
                organizationId: compute.organizationId,
                computeId: compute.id,
                label: "c1-workloads",
            },
        });
        const certificate = await db().certificate.create({
            data: {
                computeId: compute.id,
                delegationId: delegation.id,
                names: ["*.c1.fastploy.test"],
                status: "ISSUED",
                chain: "-----BEGIN CERTIFICATE-----\nMIIB\n-----END CERTIFICATE-----\n",
                fingerprint: "a".repeat(64),
                encryptedKey: CryptoUtils.encrypt("compute key"),
            },
        });
        await agentWorkService.deliver(serverId);
        const issued = server.latest("workloads.desired");
        const [replica] = workloadsDesiredZodModel.parse(issued?.payload).replicas;
        expect(replica?.spec.certificate).toMatchObject({
            path: "/etc/fastploy/tls",
            chain: "-----BEGIN CERTIFICATE-----\nMIIB\n-----END CERTIFICATE-----\n",
        });
        expect(replica?.spec.certificate?.reload.length).toBeGreaterThan(0);

        // The Server's next heartbeat is answered with the revision it applied, from the rows and without sealing a key.
        const sealing = vi.spyOn(AgeSealUtils, "seal");
        onTestFinished(() => sealing.mockRestore());
        const { result: answer, queries } = await ctx.recordQueries(() => serverLeaseService.answer(serverId));
        expect(answer).toEqual({ revision: issued?.revision, epochs: [] });
        expect(sealing).not.toHaveBeenCalled();
        expect(queries.filter((query) => query.includes('"runtime_spec"'))).toEqual([]);
        const document = (await workloadDesiredService.desiredFor(serverId)).document();
        expect(answer.revision).toBe(revisionOf(document, "a".repeat(64)));

        // The renewed certificate reaches the Server as a new revision of the same spec: the Agent reloads, not restarts.
        await db().certificate.update({
            where: { id: certificate.id },
            data: {
                chain: "-----BEGIN CERTIFICATE-----\nMIIC\n-----END CERTIFICATE-----\n",
                fingerprint: "b".repeat(64),
            },
        });
        const { revision: expected } = await serverLeaseService.answer(serverId);
        expect(expected).not.toBe(issued?.revision);
        await agentWorkService.deliver(serverId);
        const renewed = server.latest("workloads.desired");
        expect(renewed?.revision).toBe(expected);
        expect(workloadsDesiredZodModel.parse(renewed?.payload).replicas[0]?.spec.certificate?.chain).toContain("MIIC");
        expect((await db().appDeployment.findUniqueOrThrow({ where: { id: deployment.id } })).runtimeSpecHash).toBe(
            specHash,
        );
    });
});

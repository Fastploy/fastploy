import { createHash } from "node:crypto";
import { ListObjectsV2Command } from "@aws-sdk/client-s3";
import { GenericContainer, Network, type StartedNetwork, type StartedTestContainer, Wait } from "testcontainers";
import { type FakeServer, startFakeAgent } from "@/__tests__/fake-agent.utils";
import {
    type FakeImage,
    fakeImageDigest,
    fakeRegistryRequests,
    setFakeRegistry,
    startFakeRegistry,
} from "@/__tests__/fake-registry.utils";
import { createBucket, objectStorageClient, startObjectStorage, type TestObjectStorage } from "@/__tests__/minio.utils";
import { createPrismaTestContext } from "@/__tests__/prisma-test.utils";
import { testContainerOwnerLabels } from "@/__tests__/testcontainers-owner.utils";
import postgresImageMirrorService from "@/server/apps/postgres-image-mirror.service";
import { postgresImagesRevision } from "@/server/apps/postgres-images";
import { copyTag } from "@/server/builds/image-copy.utils";
import registryService from "@/server/builds/registry.service";
import agentWorkService from "@/server/compute/agent-work.service";
import computeRegistryService, { REGISTRY_IMAGE } from "@/server/compute/compute-registry.service";
import { CryptoUtils } from "@/server/utils/crypto.utils";
import { adminAuthorization } from "@/server/utils/registry-credentials.utils";

// ghcr.io, which the release's PostgreSQL images are copied from, is the fake registry.
vi.mock("undici", async (original) =>
    (await import("@/__tests__/fake-registry.utils")).withFakeRegistry(await original()),
);

const BUCKET = "images";
/** The registry's directory in the bucket; what a Compute's credential reaches is compute-credentials' to test. */
const PREFIX = "organizations/test/computes/test/registry/";
const GATEWAY_KEY = "compute-registry-integration-gateway-key";
const PORT = 5000;
const OCI_MANIFEST = "application/vnd.oci.image.manifest.v1+json";
const OCI_INDEX = "application/vnd.oci.image.index.v1+json";
const digestOf = (bytes: Buffer | string) => `sha256:${createHash("sha256").update(bytes).digest("hex")}`;

/** The registry's configuration, as the Agent writes it (agent/internal/registry, `Configuration`), on TCP. */
const configuration = (prefix: string) => `version: 0.1
log:
  level: warn
storage:
  s3:
    region: us-east-1
    regionendpoint: http://minio:9000
    bucket: ${BUCKET}
    secure: false
    forcepathstyle: true
    rootdirectory: /${prefix.replace(/\/$/, "")}
  redirect:
    disable: true
  delete:
    enabled: true
http:
  addr: :${PORT}
  relativeurls: true
`;

/**
 * The Compute's registry on Distribution 3 over MinIO, as the control plane reaches it: through the
 * gateway to the registry Server's Agent, whose admin route the FakeServer answers here as the Agent's auth proxy
 * does: the admin credential only, then Distribution itself.
 */
describe("the Compute's registry on Distribution and MinIO", () => {
    const ctx = createPrismaTestContext("compute-registry");
    const db = () => ctx.getDataAccess().client;
    let network: StartedNetwork;
    let minio: TestObjectStorage;
    let registry: StartedTestContainer;
    let fake: Awaited<ReturnType<typeof startFakeAgent>>;
    let server: FakeServer;
    let computeId: string;
    let upstream: string;
    let ghcr: Awaited<ReturnType<typeof startFakeRegistry>>;
    /** What the admin route answered, so a spec sees every request was the control plane's. */
    const refused: string[] = [];

    beforeAll(async () => {
        network = await new Network().start();
        minio = await startObjectStorage(network);
        await createBucket(minio, BUCKET, minio.endpoint.replace("localhost", "127.0.0.1"));
        registry = await new GenericContainer(REGISTRY_IMAGE)
            .withNetwork(network)
            .withEnvironment({ AWS_ACCESS_KEY_ID: minio.accessKeyId, AWS_SECRET_ACCESS_KEY: minio.secretAccessKey })
            .withCopyContentToContainer([{ content: configuration(PREFIX), target: "/etc/distribution/config.yml" }])
            .withExposedPorts(PORT)
            .withWaitStrategy(Wait.forHttp("/v2/", PORT))
            .withLabels(testContainerOwnerLabels())
            .start();
        upstream = `http://${registry.getHost()}:${registry.getMappedPort(PORT)}`;
        ghcr = await startFakeRegistry({ hosts: {} });
    }, 240_000);
    afterAll(async () => {
        ghcr?.close();
        await registry?.stop();
        await minio?.stop();
        await network?.stop();
    });

    /** A Server of a new Compute that holds the registry's storage credential, so it runs the registry. */
    beforeEach(async () => {
        vi.stubEnv("FP_AGENT_GATEWAY_KEY", GATEWAY_KEY);
        vi.stubEnv("BETTER_AUTH_SECRET", "compute-registry-integration-secret");
        vi.stubEnv("FP_PLATFORM_DOMAIN", "fastploy.test");
        fake = await startFakeAgent({ servers: 1, capabilities: ["storage.credentials", "registry"] });
        [server] = fake.servers as [FakeServer];
        computeId = fake.computeId;
        refused.length = 0;
        await db().computeCredential.create({
            data: {
                computeId,
                consumer: "REGISTRY",
                subject: "registry",
                serverId: server.id,
                prefix: PREFIX,
                scoping: "KEY",
                storageRevision: "minio",
                encryptedCredential: CryptoUtils.encrypt("{}"),
            },
        });
        const admin = adminAuthorization(await computeRegistryService.key(computeId));
        server.registry = async ({ method, path, headers, body }) => {
            if (headers["x-fastploy-registry-authorization"] !== admin) {
                refused.push(path);
                return new Response('{"errors":[{"code":"UNAUTHORIZED"}]}', { status: 401 });
            }
            const forwarded = Object.fromEntries(
                Object.entries(headers).filter(([name]) => ["accept", "content-type"].includes(name)),
            );
            return fetch(`${upstream}/${path}`, {
                method,
                headers: forwarded,
                ...(body.length > 0 ? { body: new Uint8Array(body) } : {}),
                redirect: "manual",
            });
        };
    });
    afterEach(async () => {
        await fake?.close();
        vi.unstubAllEnvs();
    });

    /** Uploads a blob to a repository, monolithically, as BuildKit's push does. */
    async function blob(repository: string, content: string) {
        const digest = digestOf(content);
        const started = await fetch(`${upstream}/v2/${repository}/blobs/uploads/`, { method: "POST" });
        const location = new URL(started.headers.get("location") ?? "", upstream);
        location.searchParams.set("digest", digest);
        const done = await fetch(location, {
            method: "PUT",
            headers: { "content-type": "application/octet-stream" },
            body: content,
        });
        expect(done.status).toBe(201);
        return { mediaType: "application/vnd.oci.image.layer.v1.tar+gzip", size: content.length, digest };
    }

    /** Pushes an image of one layer under `tag`, its bytes unique to the tag. */
    async function image(repository: string, tag: string) {
        const config = await blob(repository, `{"tag":"${repository}:${tag}"}`);
        const layer = await blob(repository, `layer of ${repository}:${tag}`);
        const manifest = JSON.stringify({
            schemaVersion: 2,
            mediaType: OCI_MANIFEST,
            config: { ...config, mediaType: "application/vnd.oci.image.config.v1+json" },
            layers: [layer],
        });
        const pushed = await fetch(`${upstream}/v2/${repository}/manifests/${tag}`, {
            method: "PUT",
            headers: { "content-type": OCI_MANIFEST },
            body: manifest,
        });
        expect(pushed.status).toBe(201);
        return { digest: digestOf(manifest), size: manifest.length, layer: layer.digest };
    }

    async function tags(repository: string) {
        const response = await fetch(`${upstream}/v2/${repository}/tags/list`);
        if (response.status === 404) return [];
        return ((await response.json()) as { tags: string[] | null }).tags ?? [];
    }

    /** The layer blobs MinIO holds under the Compute's prefix. */
    async function storedBlobs() {
        const client = objectStorageClient(minio, minio.endpoint.replace("localhost", "127.0.0.1"));
        const keys: string[] = [];
        let token: string | undefined;
        do {
            const page = await client.send(
                new ListObjectsV2Command({ Bucket: BUCKET, Prefix: PREFIX, ContinuationToken: token }),
            );
            keys.push(...(page.Contents ?? []).map(({ Key }) => Key ?? ""));
            token = page.NextContinuationToken;
        } while (token);
        return keys.filter((key) => key.includes("/blobs/sha256/")).map((key) => `sha256:${key.split("/").at(-2)}`);
    }

    it("keeps each App's newest five live images and its caches, and collects the rest's layers in MinIO", async () => {
        const { app } = await seedApp("web");
        const builds = await Promise.all(Array.from({ length: 7 }, (_, index) => image(app.id, `build-${index + 1}`)));
        await image(app.id, "buildcache");
        await image(app.id, "buildcache-fp-old");
        const gone = await image("app-deleted", "build-1");
        for (const [index] of builds.entries())
            await db().appDeployment.create({
                data: {
                    id: crypto.randomUUID(),
                    appId: app.id,
                    sequence: index + 1,
                    forceBuild: false,
                    trigger: "MANUAL",
                    status: "APPLIED",
                    buildJobName: `build-${index + 1}`,
                },
            });

        expect(await registryService.pruneImages(computeId)).toBeGreaterThan(0);

        expect((await tags(app.id)).sort()).toEqual(
            ["build-3", "build-4", "build-5", "build-6", "build-7", "buildcache"].sort(),
        );
        expect(await tags("app-deleted")).toEqual([]);
        // Deleting tags frees nothing yet: the layers go with the collection, asked of the registry's Server.
        expect(await storedBlobs()).toContain(builds[0]?.layer);
        const asked = await db().compute.findUniqueOrThrow({ where: { id: computeId } });
        expect(asked.registryCollectRequestedAt).toBeInstanceOf(Date);

        // The Agent's registry.gc runs Distribution's own collection in the registry's container.
        await agentWorkService.deliver(server.id);
        const [collection] = server.operations("registry.gc");
        expect(collection?.payload).toEqual({ timeoutSeconds: 480 });
        const collected = await registry.exec([
            "registry",
            "garbage-collect",
            "--delete-untagged",
            "/etc/distribution/config.yml",
        ]);
        expect(collected.exitCode).toBe(0);
        await server.sendResult({
            workId: collection?.id ?? "",
            attempt: 1,
            state: "SUCCEEDED",
            output: "The registry's unused layers were collected.",
            error: null,
            data: null,
        });

        const stored = await storedBlobs();
        expect(stored).not.toContain(builds[0]?.layer);
        expect(stored).not.toContain(builds[1]?.layer);
        expect(stored).not.toContain(gone.layer);
        for (const kept of builds.slice(2)) expect(stored).toContain(kept.layer);
        const cleared = await db().compute.findUniqueOrThrow({ where: { id: computeId } });
        expect(cleared.registryCollectRequestedAt).toBeNull();
        expect(refused).toEqual([]);
    });

    it("collects nothing while a build runs on the Compute", async () => {
        const { app } = await seedApp("building");
        await image(app.id, "build-1");
        const build = await db().appDeployment.create({
            data: {
                id: crypto.randomUUID(),
                appId: app.id,
                sequence: 1,
                forceBuild: false,
                trigger: "MANUAL",
                status: "BUILDING",
                buildState: "RUNNING",
            },
        });

        await expect(registryService.pruneImages(computeId)).resolves.toBeUndefined();
        expect(await tags(app.id)).toEqual(["build-1"]);

        // A purge asked for while the build runs is made once it ended.
        await registryService.purgeRegistryImages(computeId);
        const before = server.operations("registry.gc").length;
        await agentWorkService.deliver(server.id);
        expect(server.operations("registry.gc")).toHaveLength(before);
        await db().appDeployment.update({
            where: { id: build.id },
            data: { status: "APPLIED", buildState: "SUCCEEDED" },
        });
        await agentWorkService.deliver(server.id);
        expect(server.operations("registry.gc")).toHaveLength(before + 1);
    });

    it("takes turns while an image is copied, however long, and collects only once the copy ended", async () => {
        const { app } = await seedApp("copying");
        await image(app.id, "build-1");
        const finish = Promise.withResolvers<void>();
        const copying = Promise.withResolvers<void>();
        const copy = computeRegistryService.whileCopying(computeId, async () => {
            copying.resolve();
            await finish.promise;
        });
        await copying.promise;

        // A build starts in a turn of its own, and a cleanup asks for no collection that builds would wait for.
        await expect(registryService.takeTurn(computeId, async () => "started")).resolves.toBe("started");
        await registryService.purgeRegistryImages(computeId);
        expect(await computeRegistryService.collecting(computeId)).toBe(false);

        // One asked for just before the copy began waits for its end.
        await computeRegistryService.requestCollection(computeId);
        const before = server.operations("registry.gc").length;
        await agentWorkService.deliver(server.id);
        expect(server.operations("registry.gc")).toHaveLength(before);
        finish.resolve();
        await copy;
        await agentWorkService.deliver(server.id);
        expect(server.operations("registry.gc")).toHaveLength(before + 1);
    });

    it("copies an image into another App's repository byte for byte, its layers mounted, never downloaded", async () => {
        const staging = await seedApp("staging");
        const production = await seedApp("production");
        const platform = await image(staging.app.id, "build-amd64");
        const index = JSON.stringify(
            { schemaVersion: 2, mediaType: OCI_INDEX, manifests: [{ ...platform, mediaType: OCI_MANIFEST }] },
            null,
            3,
        );
        await fetch(`${upstream}/v2/${staging.app.id}/manifests/build-1`, {
            method: "PUT",
            headers: { "content-type": OCI_INDEX },
            body: index,
        });
        const digest = digestOf(index);
        // Whatever its tag names by then, the image recorded is the one copied.
        await fetch(`${upstream}/v2/${staging.app.id}/manifests/build-1`, {
            method: "PUT",
            headers: { "content-type": OCI_INDEX },
            body: index.trim().replace("\n", "\n\n"),
        });
        expect(await registryService.holdsBuild(computeId, staging.app.id, { tag: "build-1", digest })).toBe(false);

        await registryService.copyImage(
            computeId,
            { appId: staging.app.id, digest },
            { appId: production.app.id, tag: "build-2" },
        );

        expect(await registryService.holdsBuild(computeId, production.app.id, { tag: "build-2", digest })).toBe(true);
    });

    it("takes a lost attempt's tag off its image, which other tags still name", async () => {
        const { app } = await seedApp("retried");
        const { digest } = await image(app.id, "build-1");
        const stored = await fetch(`${upstream}/v2/${app.id}/manifests/build-1`, { headers: { accept: OCI_MANIFEST } });
        await fetch(`${upstream}/v2/${app.id}/manifests/build-2`, {
            method: "PUT",
            headers: { "content-type": OCI_MANIFEST },
            body: await stored.text(),
        });

        await registryService.forgetAttempt(computeId, app.id, "build-1");
        // Most lost attempts pushed nothing.
        await registryService.forgetAttempt(computeId, app.id, "build-3");

        expect(await tags(app.id)).toEqual(["build-2"]);
        expect(await registryService.holdsBuild(computeId, app.id, { tag: "build-2", digest })).toBe(true);
    });

    it("copies the release's PostgreSQL images from ghcr.io into its shared repository, which cleanups leave", async () => {
        const base: FakeImage = { layers: ["base layer", "base data"], architectures: ["amd64", "arm64"] };
        const postgis: FakeImage = { layers: ["postgis layer"], revision: 1 };
        setFakeRegistry({
            hosts: {
                "ghcr.io": { repositories: { "fastploy/postgres": { tags: { "18": base, "18-postgis": postgis } } } },
            },
        });
        const digests = [fakeImageDigest(base), fakeImageDigest(postgis)];
        vi.stubEnv(
            "FP_POSTGRES_IMAGES",
            `18=ghcr.io/fastploy/postgres:18@${digests[0]},18/postgis=ghcr.io/fastploy/postgres:18-postgis@${digests[1]}`,
        );

        await postgresImageMirrorService.ensureAll();

        expect((await tags("fastploy/postgres")).sort()).toEqual(digests.map(copyTag).sort());
        // A Server pulls the index by its digest and gets the same bytes, and every layer behind it.
        const index = await fetch(`${upstream}/v2/fastploy/postgres/manifests/${digests[0]}`, {
            headers: { accept: OCI_INDEX },
        });
        expect(digestOf(Buffer.from(await index.arrayBuffer()))).toBe(digests[0]);
        for (const layer of ["base layer", "base data", "postgis layer"]) {
            const held = await fetch(`${upstream}/v2/fastploy/postgres/blobs/${digestOf(layer)}`, { method: "HEAD" });
            expect(held.status).toBe(200);
        }
        const compute = await db().compute.findUniqueOrThrow({ where: { id: computeId } });
        expect(compute.postgresImagesMirrored).toBe(postgresImagesRevision());

        // Held already: ghcr.io is not asked again.
        fakeRegistryRequests.length = 0;
        await postgresImageMirrorService.ensure(computeId, [`ghcr.io/fastploy/postgres:18@${digests[0]}`]);
        expect(fakeRegistryRequests).toEqual([]);

        await registryService.pruneImages(computeId);
        await registryService.purgeRegistryImages(computeId);
        expect((await tags("fastploy/postgres")).sort()).toEqual(digests.map(copyTag).sort());
        // While the registry collects, nothing is copied: the collection would delete what a copy uploads. An image
        // held already needs no copy, as a PostgreSQL upgrade's are.
        await postgresImageMirrorService.ensure(computeId, [`ghcr.io/fastploy/postgres:18-postgis@${digests[1]}`]);
        await expect(
            postgresImageMirrorService.ensure(computeId, [`ghcr.io/fastploy/postgres:18@sha256:${"0".repeat(64)}`]),
        ).rejects.toThrow(/freeing space/);
        expect(refused).toEqual([]);
    });

    it("leaves the release's PostgreSQL images for later while a Deployment waits for its own", async () => {
        const base: FakeImage = { layers: ["waiting base layer"] };
        setFakeRegistry({ hosts: { "ghcr.io": { repositories: { "fastploy/postgres": { tags: { "18": base } } } } } });
        vi.stubEnv("FP_POSTGRES_IMAGES", `18=ghcr.io/fastploy/postgres:18@${fakeImageDigest(base)}`);
        const { app } = await seedApp("database");
        const waiting = await db().appDeployment.create({
            data: {
                id: crypto.randomUUID(),
                appId: app.id,
                sequence: 1,
                forceBuild: false,
                trigger: "MANUAL",
                status: "PENDING",
                imageCopyStartedAt: new Date(),
            },
        });

        const copied = copyTag(fakeImageDigest(base));
        await postgresImageMirrorService.ensureAll();
        expect(await tags("fastploy/postgres")).not.toContain(copied);
        expect((await db().compute.findUniqueOrThrow({ where: { id: computeId } })).postgresImagesMirrored).toBeNull();

        await db().appDeployment.update({ where: { id: waiting.id }, data: { status: "DEPLOYING" } });
        await postgresImageMirrorService.ensureAll();
        expect(await tags("fastploy/postgres")).toContain(copied);
    });

    it("refuses a request without the admin credential", async () => {
        const answer = await fetch(`${fake.gatewayUrl}/server/${server.id}/agent/v1/system/registry/v2/_catalog`, {
            headers: { authorization: `Bearer ${GATEWAY_KEY}` },
        });
        expect(answer.status).toBe(401);
        expect(refused).toEqual(["v2/_catalog"]);
    });

    async function seedApp(name: string) {
        const compute = await db().compute.findUniqueOrThrow({ where: { id: computeId } });
        const project = await db().project.create({
            data: { name, organizationId: compute.organizationId },
        });
        const environment = await db().environment.create({
            data: {
                id: crypto.randomUUID(),
                organizationId: compute.organizationId,
                projectId: project.id,
                computeId,
                name,
                slug: name,
                type: "PRODUCTION",
            },
        });
        const app = await db().app.create({
            data: { name, projectId: project.id, environmentId: environment.id, appType: "APP", sourceType: "GIT" },
        });
        return { app, environment };
    }
});

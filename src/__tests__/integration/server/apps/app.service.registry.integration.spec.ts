vi.mock("undici", async (original) =>
    (await import("@/__tests__/fake-registry.utils")).withFakeRegistry(await original()),
);
// Everything a deploy does on the runtime; this spec is about what reaches it.
vi.mock("@/server/deployments/deployment.service", () => ({
    default: { createDeployment: vi.fn(), validateDeployment: vi.fn() },
}));
// A deploy here ends once its rollout is asked for.
vi.mock("@/server/signals/rollout.signal", () => ({ rolloutSignal: { publish: vi.fn(async () => undefined) } }));
vi.mock("@/server/deployments/deployment-logs.service", () => ({
    default: {
        setOwnerAppId: vi.fn(),
        catchErrosAndLog: vi.fn(async (_id: string, operation: () => Promise<unknown>) => operation()),
    },
    dlog: vi.fn(),
}));

import type { Server } from "node:http";
import { type FakeServer, startFakeAgent } from "@/__tests__/fake-agent.utils";
import {
    type FakeImage,
    type FakeRegistryState,
    fakeImageDigest,
    setFakeRegistry,
    startFakeRegistry,
} from "@/__tests__/fake-registry.utils";
import {
    createPrismaTestContext,
    createTestOrganizationAndCompute,
    createTestProjectAndEnvironment,
} from "@/__tests__/prisma-test.utils";
import appService from "@/server/apps/app.service";
import containerRegistryConnectionService from "@/server/connections/container-registry-connection.service";
import deploymentService from "@/server/deployments/deployment.service";
import { dlog } from "@/server/deployments/deployment-logs.service";
import imagePullService from "@/server/deployments/image-pull.service";
import { type LiveStatusEvent, liveStatusEvents } from "@/server/deployments/live-status-events.utils";
import { closeListenConnection } from "@/server/signals/notify";
import { CryptoUtils } from "@/server/utils/crypto.utils";
import { DeploymentFailedException, DeploymentRetryingError } from "@/shared/model/service.exception.model";

const latest: FakeImage = { ports: ["3000/tcp"], architectures: ["amd64", "arm64"], revision: 1 };
const registries = (web: FakeImage = latest): FakeRegistryState => ({
    hosts: {
        "ghcr.io": {
            username: "octo",
            password: "ghp_good",
            repositories: { "acme/web": { private: true, tags: { latest: web } } },
        },
        "registry.example.com": { down: true },
    },
    github: { token: "ghp_good", scopes: "read:packages", packages: { acme: ["web"] } },
});
const PRIVATE_IMAGE = "ghcr.io/acme/web:latest";

describe("pulling private images", () => {
    const ctx = createPrismaTestContext("app-service-registry");
    let server: Server;
    beforeAll(async () => {
        server = await startFakeRegistry(registries());
    });
    afterAll(async () => {
        server.close();
        await closeListenConnection();
    });

    let organizationId: string;
    let projectId: string;
    let environmentId: string;
    beforeEach(async () => {
        vi.clearAllMocks();
        setFakeRegistry(registries());
        const { organization, compute } = await createTestOrganizationAndCompute("registry");
        const { project, environment } = await createTestProjectAndEnvironment("Registry", organization.id, compute.id);
        organizationId = organization.id;
        projectId = project.id;
        environmentId = environment.id;
    });

    const createApp = async (name: string, containerImageSource: string, patch: object = {}) =>
        appService.save({ name, projectId, environmentId, sourceType: "CONTAINER", containerImageSource, ...patch });
    /** A connection stored as it is, without the sign-in a save does. */
    const storeConnection = (name: string, registryHost: string, password: string, createdAt = new Date()) =>
        ctx.getDataAccess().client.containerRegistryConnection.create({
            data: {
                organizationId,
                name,
                provider: "GHCR",
                registryHost,
                username: "octo",
                encryptedPassword: CryptoUtils.encrypt(password),
                createdAt,
            },
        });
    const deployed = () => vi.mocked(deploymentService.createDeployment).mock.lastCall?.[1];
    const deployment = (id: string) => ctx.getDataAccess().client.appDeployment.findUniqueOrThrow({ where: { id } });

    it("fails a private image fast, and pulls it with a connection added later, pinned to its digest", async () => {
        const app = await createApp("web", PRIVATE_IMAGE);
        expect(app.containerRegistryConnectionId).toBeNull();
        const announced: LiveStatusEvent[] = [];
        const unsubscribe = liveStatusEvents.subscribe((event) => void announced.push(event));

        const failed = crypto.randomUUID();
        const reason =
            "Fastploy can't pull ghcr.io/acme/web:latest. It is private or doesn't exist: check the name, or add a Registry connection for ghcr.io with a classic token that has read:packages.";
        await expect(appService.buildAndDeploy(app.id, false, failed)).rejects.toThrow(reason);
        expect(deploymentService.createDeployment).not.toHaveBeenCalled();
        const record = await deployment(failed);
        expect(record).toMatchObject({ status: "ERROR", imageDigest: null });
        // The canvas's live status stream hears of the App through PostgreSQL and reads its failed request again.
        await vi.waitFor(() => expect(announced).toContainEqual({ appId: app.id }));
        unsubscribe();

        await containerRegistryConnectionService.save(organizationId, {
            name: "GHCR",
            provider: "GHCR",
            registryHost: "ghcr.io",
            username: "octo",
            password: "ghp_good",
        });
        const id = await appService.buildAndDeploy(app.id);

        const digest = fakeImageDigest(latest);
        expect(deployed()).toMatchObject({
            containerImageSource: `${PRIVATE_IMAGE}@${digest}`,
            containerRegistryUsername: "octo",
            containerRegistryPassword: "ghp_good",
        });
        expect(await deployment(id)).toMatchObject({ status: "DEPLOYING", imageDigest: digest });
        expect(dlog).toHaveBeenCalledWith(id, `Pulling ${PRIVATE_IMAGE} at ${digest} with Registry connection GHCR.`);
    });

    it("pulls with the most specific connection, then the oldest, unless the App names one", async () => {
        const broad = await storeConnection("GHCR", "ghcr.io", "ghp_good", new Date("2026-01-01"));
        await storeConnection("GHCR newer", "ghcr.io", "wrong", new Date("2026-02-01"));
        const acme = await storeConnection("GHCR acme", "ghcr.io/acme", "ghp_good", new Date("2026-03-01"));
        const pulls = (image: string, containerRegistryConnectionId: string | null = null) =>
            containerRegistryConnectionService.pullCredentials(organizationId, {
                containerImageSource: image,
                containerRegistryConnectionId,
            });

        expect((await pulls(PRIVATE_IMAGE))?.connection?.name).toBe("GHCR acme");
        expect((await pulls("ghcr.io/other/api:1"))?.connection?.name).toBe("GHCR");
        expect((await pulls(PRIVATE_IMAGE, broad.id))?.connection?.name).toBe("GHCR");
        expect(await pulls("nginx:alpine")).toBeUndefined();
        await expect(pulls("nginx:alpine", acme.id)).rejects.toThrow(
            "Container Registry GHCR acme is for ghcr.io/acme, not nginx:alpine. Choose another.",
        );

        const app = await createApp("web", PRIVATE_IMAGE, { containerRegistryConnectionId: broad.id });
        await appService.buildAndDeploy(app.id);
        expect(deployed()).toMatchObject({
            containerRegistryConnectionId: broad.id,
            containerRegistryPassword: "ghp_good",
        });
    });

    it("keeps credentials entered for the App over any connection", async () => {
        await storeConnection("GHCR", "ghcr.io", "wrong");
        const app = await createApp("web", PRIVATE_IMAGE, {
            containerRegistryUsername: "octo",
            containerRegistryPassword: "ghp_good",
        });

        const id = await appService.buildAndDeploy(app.id);

        expect(deployed()).toMatchObject({ containerRegistryUsername: "octo", containerRegistryPassword: "ghp_good" });
        expect(dlog).toHaveBeenCalledWith(id, expect.stringContaining("with this App's registry credentials."));
    });

    it("forgets the App's registry and Git credentials once its image or repository is on another host", async () => {
        const credentials = { containerRegistryUsername: "octo", containerRegistryPassword: "ghp_good" };
        const stored = (id: string) =>
            ctx.getDataAccess().client.app.findUniqueOrThrow({
                where: { id },
                select: {
                    gitUsername: true,
                    gitToken: true,
                    containerRegistryUsername: true,
                    containerRegistryPassword: true,
                },
            });
        const app = await createApp("web", PRIVATE_IMAGE, credentials);
        const before = await stored(app.id);
        await appService.save({
            id: app.id,
            containerImageSource: "ghcr.io/acme/web:2",
            containerRegistryPassword: null,
        });
        expect(await stored(app.id)).toEqual(before);

        const moved = { id: app.id, containerImageSource: "registry.example.com/acme/web:1" };
        await appService.save({ ...moved, containerRegistryUsername: "octo", containerRegistryPassword: null });
        const none = { containerRegistryUsername: null, containerRegistryPassword: null };
        expect(await stored(app.id)).toMatchObject(none);

        const git = { sourceType: "GIT", gitBranch: "main", gitUsername: "ci" };
        const built = await createApp("api", "", {
            ...git,
            containerImageSource: null,
            gitUrl: "https://git.example.com/shop.git",
            gitToken: "secret",
        });
        await appService.save({ id: built.id, gitUrl: "https://git.example.org/shop.git", gitToken: null });
        expect(await stored(built.id)).toMatchObject({ gitUsername: null, gitToken: null });
    });

    it("keeps the App's registry credentials from the image of another registry it rolls back to", async () => {
        const app = await createApp("web", PRIVATE_IMAGE, {
            containerRegistryUsername: "octo",
            containerRegistryPassword: "ghp_good",
        });
        const first = await appService.buildAndDeploy(app.id);
        await appService.save({
            id: app.id,
            containerImageSource: "registry.example.com/acme/web:1",
            containerRegistryUsername: "team",
            containerRegistryPassword: "other",
        });
        await appService.redeployPrevious(app.id, first, { trigger: "rollback", triggeredBy: "Alex" });
        expect(deployed()).toMatchObject({ containerRegistryPassword: "ghp_good" });
        expect(await ctx.getDataAccess().client.app.findUniqueOrThrow({ where: { id: app.id } })).toMatchObject({
            containerImageSource: PRIVATE_IMAGE,
            containerRegistryUsername: null,
            containerRegistryPassword: null,
        });
    });

    it("names the connection whose token the registry rejects, and says a missing tag may be one the token cannot see", async () => {
        await storeConnection("GHCR", "ghcr.io", "revoked");
        const rejected = await createApp("web", PRIVATE_IMAGE);
        const missing = await createApp("api", "ghcr.io/acme/web:nope");

        await expect(appService.buildAndDeploy(rejected.id)).rejects.toThrow(
            "ghcr.io rejected the token of Registry connection GHCR for ghcr.io/acme/web:latest. Check the image name; if it is right, update the token or give it access to acme/web.",
        );
        await ctx.getDataAccess().client.containerRegistryConnection.updateMany({
            data: { encryptedPassword: CryptoUtils.encrypt("ghp_good") },
        });
        await expect(appService.buildAndDeploy(missing.id)).rejects.toThrow(
            "ghcr.io/acme/web:nope doesn't exist, or the token of Registry connection GHCR can't see acme/web. Check the image name and tag; if they are right, give the token access.",
        );
        expect(deploymentService.createDeployment).not.toHaveBeenCalled();
    });

    it("refuses an image in the Compute's image storage, which Servers pull with its own credentials", async () => {
        const { computeId } = await ctx
            .getDataAccess()
            .client.environment.findUniqueOrThrow({ where: { id: environmentId }, select: { computeId: true } });
        await ctx
            .getDataAccess()
            .client.compute.update({ where: { id: computeId }, data: { registryHost: "10.43.0.17:5000" } });
        const app = await createApp("web", "10.43.0.17:5000/another-app:build-1");

        await expect(appService.buildAndDeploy(app.id)).rejects.toThrow(
            "10.43.0.17:5000/another-app:build-1 is in the Compute's image storage, which keeps the images Fastploy builds for each App. Deploy an image from a Container Registry instead.",
        );
        expect(deploymentService.createDeployment).not.toHaveBeenCalled();
    });

    it("fails the Deployment when neither Fastploy nor a Server can read the digest: a Server runs an image only by it", async () => {
        const app = await createApp("web", "registry.example.com/team/api:1");
        const failed = crypto.randomUUID();

        await expect(appService.buildAndDeploy(app.id, false, failed)).rejects.toThrow(
            "Fastploy couldn't reach registry.example.com to check registry.example.com/team/api:1, and no Server of the Compute that runs Apps is connected to check it instead. Deploy again once one is.",
        );
        expect(deploymentService.createDeployment).not.toHaveBeenCalled();
        expect(await deployment(failed)).toMatchObject({ status: "ERROR", failedStage: "IMAGE", imageDigest: null });
    });

    it("announces a failed predeploy command on the live status stream, and nothing for a deploy that may recover", async () => {
        await storeConnection("GHCR", "ghcr.io", "ghp_good");
        const app = await createApp("web", PRIVATE_IMAGE);
        const announced: LiveStatusEvent[] = [];
        const unsubscribe = liveStatusEvents.subscribe((event) => void announced.push(event));
        const reason = "The predeploy command failed with exit code 1. Its output is in the deploy log.";
        vi.mocked(deploymentService.createDeployment)
            .mockRejectedValueOnce(new DeploymentFailedException(reason))
            .mockRejectedValueOnce(new Error("Compute Agent is offline."));

        const failed = crypto.randomUUID();
        await expect(appService.buildAndDeploy(app.id, false, failed)).rejects.toThrow(reason);
        await vi.waitFor(() => expect(announced).toContainEqual({ appId: app.id }));
        expect(await deployment(failed)).toMatchObject({ status: "ERROR", errorMessage: reason });

        const retried = crypto.randomUUID();
        await expect(appService.buildAndDeploy(app.id, false, retried)).rejects.toBeInstanceOf(DeploymentRetryingError);
        // An offline Agent is retried, not failed: its request stays queued.
        await new Promise((resolve) => setTimeout(resolve, 500));
        unsubscribe();
        expect((await deployment(retried)).status).not.toBe("ERROR");
    });

    it("rolls back to the digest it ran, even after the tag moved", async () => {
        await storeConnection("GHCR", "ghcr.io", "ghp_good");
        const app = await createApp("web", PRIVATE_IMAGE);
        const first = await appService.buildAndDeploy(app.id);
        const moved = { ...latest, revision: 2 };
        setFakeRegistry(registries(moved));
        await appService.buildAndDeploy(app.id);
        expect(deployed()?.containerImageSource).toBe(`${PRIVATE_IMAGE}@${fakeImageDigest(moved)}`);

        const rollBack = await appService.redeployPrevious(app.id, first, {
            trigger: "rollback",
            triggeredBy: "Alex",
        });

        expect(deployed()?.containerImageSource).toBe(`${PRIVATE_IMAGE}@${fakeImageDigest(latest)}`);
        expect((await deployment(rollBack)).imageDigest).toBe(fakeImageDigest(latest));
    });

    it("tells the image page who pulls an image and which port it listens on", async () => {
        await storeConnection("GHCR", "ghcr.io", "ghp_good");

        expect(await imagePullService.inspect(organizationId, PRIVATE_IMAGE, null)).toEqual({
            connection: { id: expect.any(String), name: "GHCR" },
            ports: [3000],
            problem: null,
            message: null,
        });
        expect(await imagePullService.listTags(organizationId, "ghcr.io/acme/web", null)).toEqual(["latest"]);
        expect(
            await containerRegistryConnectionService.listRepositories(
                organizationId,
                (await storeConnection("Org", "ghcr.io/acme", "ghp_good")).id,
            ),
        ).toEqual(["ghcr.io/acme/web"]);
        await expect(imagePullService.listTags(organizationId, "ghcr.io/acme/secret", null)).rejects.toThrow(
            "ghcr.io rejected the token of Registry connection Org for ghcr.io/acme/secret. Check the image name; if it is right, update the token or give it access to acme/secret.",
        );
    });

    describe("saving a connection", () => {
        const save = (patch: object = {}) =>
            containerRegistryConnectionService.save(organizationId, {
                name: "GHCR",
                provider: "GHCR",
                registryHost: "https://GHCR.io/",
                username: "octo",
                password: "ghp_good",
                ...patch,
            });

        it("signs in first and says what is wrong with the token", async () => {
            await expect(save({ password: "nope" })).rejects.toThrow(
                "GitHub refused the token. GitHub needs a classic token with read:packages.",
            );
            setFakeRegistry({ ...registries(), github: { token: "ghp_good", scopes: "repo", packages: {} } });
            await expect(save()).rejects.toThrow("GitHub accepted the token, but it lacks read:packages.");
            setFakeRegistry(registries());

            const { connection, message } = await save();

            expect(connection).toMatchObject({ registryHost: "ghcr.io", lastTestSucceeded: true });
            expect(message).toBe("Container Registry saved");
        });

        it("asks for the password again for another registry, and keeps it for another owner of the same one", async () => {
            const { connection } = await save();
            const edit = { id: connection.id, password: "" };
            await expect(
                save({ ...edit, provider: "GENERIC", registryHost: "registry.example.com" }),
            ).rejects.toMatchObject({
                errors: { password: ["The registry changed, so enter a token or password for it."] },
            });
            await expect(save({ ...edit, registryHost: "ghcr.io/acme" })).resolves.toMatchObject({
                connection: { registryHost: "ghcr.io/acme", lastTestSucceeded: true },
            });
        });

        it("saves a registry it cannot reach untested", async () => {
            const { connection, message } = await save({
                provider: "GENERIC",
                registryHost: "registry.example.com",
            });

            expect(message).toBe(
                "Container Registry saved. Fastploy couldn't reach registry.example.com to check the token.",
            );
            expect(connection).toMatchObject({ lastTestedAt: null, lastTestSucceeded: null });
        });
    });

    it("refuses to delete a connection an App would be left without, and hands others to the next match", async () => {
        const only = await storeConnection("GHCR", "ghcr.io", "ghp_good", new Date("2026-01-01"));
        await createApp("web", PRIVATE_IMAGE, { containerRegistryConnectionId: only.id });

        await expect(containerRegistryConnectionService.deleteById(organizationId, only.id)).rejects.toThrow(
            "Can't delete it: no other Container Registry covers the image of web (Production). Add another first, or change the image.",
        );

        await storeConnection("GHCR acme", "ghcr.io/acme", "ghp_good");
        await containerRegistryConnectionService.deleteById(organizationId, only.id);

        const app = await ctx.getDataAccess().client.app.findFirstOrThrow({ where: { name: "web" } });
        expect(app.containerRegistryConnectionId).toBeNull();
        expect((await containerRegistryConnectionService.pullCredentials(organizationId, app))?.connection?.name).toBe(
            "GHCR acme",
        );
        await expect(containerRegistryConnectionService.deleteById(organizationId, only.id)).rejects.toThrow(
            "Container Registry not found.",
        );
    });

    describe("on a registry only the Compute's Servers reach", () => {
        const SERVER_DIGEST = `sha256:${"5".repeat(64)}`;
        const IMAGE = "registry.example.com/team/api:1";
        let fake: Awaited<ReturnType<typeof startFakeAgent>> | undefined;
        let servers: [FakeServer, FakeServer];
        let names: string[];
        beforeEach(async () => {
            vi.stubEnv("BETTER_AUTH_SECRET", "registry-integration-secret");
            vi.stubEnv("FP_PLATFORM_DOMAIN", "fastploy.test");
            vi.stubEnv("FP_AGENT_GATEWAY_KEY", "registry-integration-gateway-key-0001");
            fake = await startFakeAgent({ servers: 2 });
            servers = fake.servers as [FakeServer, FakeServer];
            const compute = await ctx
                .getDataAccess()
                .client.compute.findUniqueOrThrow({ where: { id: fake.computeId } });
            const { project, environment } = await createTestProjectAndEnvironment(
                "Private",
                compute.organizationId,
                compute.id,
            );
            organizationId = compute.organizationId;
            projectId = project.id;
            environmentId = environment.id;
            names = await Promise.all(
                servers.map(
                    async ({ id }) =>
                        (await ctx.getDataAccess().client.computeNode.findUniqueOrThrow({ where: { id } })).name,
                ),
            );
        });
        afterEach(async () => {
            await fake?.close();
            vi.unstubAllEnvs();
        });

        it("has a Server read the digest with the sealed credential, and pins the Deployment to it", async () => {
            const asked: { server: number; image: string; credential: unknown }[] = [];
            servers[0].streams.resolveImage = (image, credential) => {
                asked.push({ server: 0, image, credential });
                return { digest: null, problem: "unreachable", error: "dial tcp 10.0.0.5:443: i/o timeout" };
            };
            servers[1].streams.resolveImage = (image, credential) => {
                asked.push({ server: 1, image, credential });
                return { digest: SERVER_DIGEST, problem: null, error: null };
            };
            const app = await createApp("api", IMAGE, {
                containerRegistryUsername: "deploy",
                containerRegistryPassword: "s3cret",
            });

            const id = await appService.buildAndDeploy(app.id);

            // The first Server cannot reach the registry either; the next one reads the digest.
            const credential = { host: "registry.example.com", username: "deploy", password: "s3cret" };
            expect(asked).toEqual([
                { server: 0, image: IMAGE, credential },
                { server: 1, image: IMAGE, credential },
            ]);
            expect(deployed()?.containerImageSource).toBe(`${IMAGE}@${SERVER_DIGEST}`);
            expect(await deployment(id)).toMatchObject({ status: "DEPLOYING", imageDigest: SERVER_DIGEST });
            expect(dlog).toHaveBeenCalledWith(
                id,
                `Pulling ${IMAGE} at ${SERVER_DIGEST} with this App's registry credentials, as Server ${names[1]} read it: Fastploy couldn't reach registry.example.com.`,
            );
        });

        it("asks a Server that runs the App first, and fails as the registry refuses it from there", async () => {
            const asked: number[] = [];
            servers[0].streams.resolveImage = () => {
                asked.push(0);
                return { digest: SERVER_DIGEST, problem: null, error: null };
            };
            servers[1].streams.resolveImage = () => {
                asked.push(1);
                return { digest: null, problem: "not_found", error: "registry.example.com/team/api:1: not found" };
            };
            const app = await createApp("api", IMAGE);
            await ctx.getDataAccess().client.replica.create({
                data: { id: "r-api", appId: app.id, environmentId, serverId: servers[1].id },
            });

            await expect(appService.buildAndDeploy(app.id)).rejects.toThrow(
                `${IMAGE} doesn't exist. Check the image name and tag.`,
            );
            expect(asked).toEqual([1]);
            expect(deploymentService.createDeployment).not.toHaveBeenCalled();
        });

        it("fails once no Server reaches the registry either", async () => {
            servers[0].reachable = false;
            servers[1].streams.resolveImage = () => ({ digest: null, problem: "unreachable", error: "no such host" });
            const app = await createApp("api", IMAGE);
            const failed = crypto.randomUUID();

            await expect(appService.buildAndDeploy(app.id, false, failed)).rejects.toThrow(
                "Neither Fastploy nor the Compute's Servers could reach registry.example.com to check registry.example.com/team/api:1. Check that the Servers reach registry.example.com, then deploy again.",
            );
            expect(await deployment(failed)).toMatchObject({
                status: "ERROR",
                failedStage: "IMAGE",
                imageDigest: null,
            });
        });
    });
});

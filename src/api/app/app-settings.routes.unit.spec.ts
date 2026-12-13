const mocks = vi.hoisted(() => ({
    resolve: vi.fn(),
    stored: vi.fn(),
    save: vi.fn(),
    publicKey: vi.fn(),
    ensureKey: vi.fn(),
    regenerateKey: vi.fn(),
    saveVariables: vi.fn(),
    remoteBranches: vi.fn(),
    detectDockerfile: vi.fn(),
    gitCredentials: vi.fn(),
    imageCredentials: vi.fn(),
    githubBranches: vi.fn(),
    githubRepositories: vi.fn(),
    githubCredentials: vi.fn(),
    assertSelection: vi.fn(),
    savePreviews: vi.fn(),
}));
vi.mock("@/api/resolvers", () => ({ resolve: mocks.resolve }));
vi.mock("@/api/authorize", () => ({ authorize: vi.fn(), requireOperator: vi.fn() }));
vi.mock("@/server/apps/app.service", () => ({ default: { getById: mocks.stored, save: mocks.save } }));
vi.mock("@/server/apps/app-git-ssh-key.service", () => ({
    default: {
        getPublicKey: mocks.publicKey,
        ensurePublicKey: mocks.ensureKey,
        generateOrRegenerate: mocks.regenerateKey,
    },
}));
vi.mock("@/server/apps/app-variables.service", () => ({ default: { save: mocks.saveVariables } }));
vi.mock("@/server/builds/git.service", () => ({
    default: { listRemoteBranches: mocks.remoteBranches, detectDockerfilePath: mocks.detectDockerfile },
}));
vi.mock("@/server/connections/git-connection.service", () => ({
    default: { getCredentialsForRepository: mocks.gitCredentials },
}));
vi.mock("@/server/connections/container-registry-connection.service", () => ({
    default: { getCredentialsForImage: mocks.imageCredentials },
}));
vi.mock("@/server/connections/github-app.service", () => ({
    default: {
        listBranches: mocks.githubBranches,
        listRepositories: mocks.githubRepositories,
        getRepositoryCredentials: mocks.githubCredentials,
        assertRepositorySelection: mocks.assertSelection,
    },
}));
vi.mock("@/server/deployments/preview-deployment.service", () => ({ default: { saveSettings: mocks.savePreviews } }));
vi.mock("@/server/stacks/file/environment-preview.service", () => ({
    default: { retryWaiting: async () => undefined },
}));

import { createTestApp } from "@/__tests__/app-test.utils";
import { ServiceException } from "@/shared/model/service.exception.model";
import type { UserSession } from "@/shared/model/sim-session.model";
import { appRoutesUnderTest, TEST_SESSION } from "./app-routes-test.utils";
import { appSettingsRoutes } from "./app-settings.routes";

const APP = "demo-app";
const INSTALLATION = "7d2c4b8e-1f3a-4c5d-9e6f-0a1b2c3d4e5f";
const call = appRoutesUnderTest(appSettingsRoutes);
const saved = () => mocks.save.mock.lastCall?.[0];
const limits = {
    replicas: 2,
    autoscalingEnabled: false,
    autoscalingMinReplicas: 1,
    autoscalingMaxReplicas: 3,
    autoscalingCpuUtilization: 80,
    availabilityMode: "STANDARD",
    memoryReservation: null,
    memoryLimit: null,
    cpuReservation: null,
    cpuLimit: null,
};
const repository = {
    githubAppInstallationId: INSTALLATION,
    githubRepositoryId: "7",
    githubRepositoryOwner: "acme",
    githubRepositoryName: "shop",
};
const noRunAs = { securityContextRunAsUser: null, securityContextRunAsGroup: null, securityContextFsGroup: null };

beforeEach(() => {
    vi.clearAllMocks();
    vi.stubEnv("FP_ENABLE_PRIVILEGED_APPS", "false");
    mocks.resolve.mockResolvedValue({ rows: { app: { id: APP } }, subject: {} });
    mocks.stored.mockResolvedValue({ ...createTestApp({ sourceType: "GITHUB" }), previewSourceAppId: null });
});

describe("the App's source", () => {
    it("saves a container image, clearing every Git field", async () => {
        const { status } = await call("POST", `/apps/${APP}/source`, {
            sourceType: "CONTAINER",
            containerImageSource: "nginx:1",
        });
        expect(status).toBe(200);
        expect(saved()).toMatchObject({
            id: APP,
            sourceType: "CONTAINER",
            containerImageSource: "nginx:1",
            gitUrl: null,
            githubRepositoryName: null,
        });
    });

    it("refuses a Git source for a database, a Git SSH source without a key, and an incomplete source", async () => {
        mocks.stored.mockResolvedValueOnce(createTestApp({ appType: "POSTGRES" }));
        const database = await call("POST", `/apps/${APP}/source`, {
            sourceType: "GIT_SSH",
            gitUrl: "git@github.com:acme/shop.git",
            gitBranch: "main",
        });
        expect(database.status).toBe(400);

        mocks.publicKey.mockResolvedValueOnce(undefined);
        const ssh = await call("POST", `/apps/${APP}/source`, {
            sourceType: "GIT_SSH",
            gitUrl: "git@github.com:acme/shop.git",
            gitBranch: "main",
        });
        expect(ssh.status).toBe(400);
        expect(JSON.stringify(ssh.body)).toContain("Generate a deploy key");

        const incomplete = await call("POST", `/apps/${APP}/source`, {
            sourceType: "GITHUB",
            githubAppInstallationId: INSTALLATION,
        });
        expect(incomplete.status).toBe(422);
        expect(mocks.save).not.toHaveBeenCalled();
    });

    it("saves an HTTPS Git source through a connection that reaches the repository, clearing GitHub and image", async () => {
        const source = { sourceType: "GIT", gitUrl: "https://git.example.test/shop.git", gitBranch: "main" };
        const { status } = await call("POST", `/apps/${APP}/source`, { ...source, gitConnectionId: "c-1" });
        expect(status).toBe(200);
        expect(mocks.gitCredentials).toHaveBeenCalledWith(TEST_SESSION.organizationId, "c-1", source.gitUrl);
        expect(saved()).toMatchObject({
            id: APP,
            ...source,
            gitConnectionId: "c-1",
            gitUsername: null,
            gitToken: null,
            githubRepositoryName: null,
            containerImageSource: null,
        });
    });

    it("saves an HTTPS Git source with its own credentials without a connection, and refuses one it cannot reach", async () => {
        const source = { sourceType: "GIT", gitUrl: "https://git.example.test/shop.git", gitBranch: "main" };
        await call("POST", `/apps/${APP}/source`, { ...source, gitUsername: "deploy", gitToken: "token-1" });
        expect(mocks.gitCredentials).not.toHaveBeenCalled();
        expect(saved()).toMatchObject({ gitUsername: "deploy", gitToken: "token-1", gitConnectionId: null });

        mocks.save.mockClear();
        mocks.gitCredentials.mockRejectedValueOnce(new ServiceException("This connection can't reach the repository."));
        const refused = await call("POST", `/apps/${APP}/source`, { ...source, gitConnectionId: "c-2" });
        expect(refused.status).toBe(400);
        expect(mocks.save).not.toHaveBeenCalled();
    });

    it("makes and replaces the deploy key", async () => {
        mocks.ensureKey.mockResolvedValue("ssh-ed25519 AAA");
        mocks.regenerateKey.mockResolvedValue("ssh-ed25519 BBB");
        expect((await call("POST", `/apps/${APP}/git-ssh-key`, {})).body).toEqual({ publicKey: "ssh-ed25519 AAA" });
        expect((await call("POST", `/apps/${APP}/git-ssh-key/regenerate`, {})).body).toEqual({
            publicKey: "ssh-ed25519 BBB",
        });
    });

    it("reads branches with the source's credentials, and lists an installation's repositories", async () => {
        mocks.githubBranches.mockResolvedValue(["main"]);
        const github = { githubAppInstallationId: INSTALLATION, githubRepositoryId: "7" };
        const lookup = { ...github, githubRepositoryOwner: "acme", githubRepositoryName: "shop" };
        expect((await call("POST", `/apps/${APP}/git/branches`, { sourceType: "GITHUB", ...lookup })).body).toEqual([
            "main",
        ]);
        expect(mocks.githubBranches).toHaveBeenCalledWith("org-1", expect.objectContaining(lookup));

        mocks.gitCredentials.mockResolvedValue({ username: "bot", token: "secret" });
        mocks.remoteBranches.mockResolvedValue(["dev"]);
        const git = { sourceType: "GIT", gitUrl: "https://git.example.test/shop.git", gitConnectionId: "c-1" };
        expect((await call("POST", `/apps/${APP}/git/branches`, git)).body).toEqual(["dev"]);
        expect(mocks.remoteBranches).toHaveBeenCalledWith(
            expect.objectContaining({ id: APP, gitUsername: "bot", gitToken: "secret" }),
        );

        mocks.githubRepositories.mockResolvedValue([]);
        const repositories = await call("GET", `/apps/${APP}/github-repositories?installationId=${INSTALLATION}`);
        expect(repositories).toEqual({ status: 200, body: [] });
        expect(mocks.githubRepositories).toHaveBeenCalledWith("org-1", INSTALLATION);
    });

    it("lists the branches of the App's own repository", async () => {
        mocks.githubBranches.mockResolvedValue(["main", "feature/search"]);
        mocks.stored.mockResolvedValue({ ...createTestApp({ sourceType: "GITHUB", ...repository }) });

        expect(await call("GET", `/apps/${APP}/branches`)).toEqual({ status: 200, body: ["main", "feature/search"] });
        expect(mocks.githubBranches).toHaveBeenCalledWith("org-1", repository);
    });

    it("saves a branch the repository has with its root directory, and nothing else", async () => {
        mocks.githubBranches.mockResolvedValue(["main", "feature/search"]);
        mocks.stored.mockResolvedValue({
            ...createTestApp({ sourceType: "GITHUB", gitBranch: "main", ...repository }),
            previewSourceAppId: null,
        });

        const changed = await call("POST", `/apps/${APP}/branch`, {
            gitBranch: "feature/search",
            rootDirectory: "./apps//web/",
        });

        expect(changed.status).toBe(200);
        expect(saved()).toEqual({ id: APP, gitBranch: "feature/search", rootDirectory: "apps/web" });
    });

    it("refuses a branch the repository lacks, a preview's branch, and an image's", async () => {
        mocks.githubBranches.mockResolvedValue(["main"]);
        mocks.stored.mockResolvedValue({
            ...createTestApp({ sourceType: "GITHUB", gitBranch: "main", ...repository }),
            previewSourceAppId: null,
        });
        const branch = { gitBranch: "gone", rootDirectory: "" };

        const missing = await call("POST", `/apps/${APP}/branch`, branch);
        expect(missing.status).toBe(422);
        expect(JSON.stringify(missing.body)).toContain("The repository has no branch gone.");

        mocks.stored.mockResolvedValueOnce({ ...createTestApp({ sourceType: "GITHUB" }), previewSourceAppId: "app-0" });
        expect((await call("POST", `/apps/${APP}/branch`, branch)).status).toBe(400);
        mocks.stored.mockResolvedValueOnce({ ...createTestApp({ sourceType: "CONTAINER" }), previewSourceAppId: null });
        expect((await call("POST", `/apps/${APP}/branch`, branch)).status).toBe(400);
        expect(mocks.save).not.toHaveBeenCalled();
    });

    it("answers null when a branch has no Dockerfile", async () => {
        mocks.detectDockerfile.mockResolvedValue(undefined);
        const { body } = await call("POST", `/apps/${APP}/dockerfile/detect`, {
            sourceType: "GIT_SSH",
            gitUrl: "git@github.com:acme/shop.git",
            gitBranch: "main",
        });
        expect(body).toEqual({ dockerfilePath: null });
    });
});

describe("building and running", () => {
    it("keeps a Dockerfile build's settings, and refuses build settings for an image", async () => {
        const dockerfile = { buildMethod: "DOCKERFILE", dockerfilePath: "Dockerfile", dockerBuildTarget: "web" };
        expect((await call("POST", `/apps/${APP}/build-config`, dockerfile)).status).toBe(200);
        expect(saved()).toMatchObject({ id: APP, buildMethod: "DOCKERFILE", dockerBuildTarget: "web" });

        mocks.stored.mockResolvedValueOnce(createTestApp({ sourceType: "CONTAINER" }));
        expect((await call("POST", `/apps/${APP}/build-config`, { buildMethod: "AUTOMATIC" })).status).toBe(400);
    });

    it("keeps watch paths only for push deploys, and only for GitHub Apps", async () => {
        const automation = { autoDeploy: true, deployTrigger: "PUSH", watchPaths: "apps/web/**" };
        expect((await call("POST", `/apps/${APP}/git-automation`, automation)).status).toBe(200);
        expect(saved()).toEqual({ id: APP, autoDeploy: true, deployTrigger: "PUSH", watchPaths: ["apps/web/**"] });

        mocks.stored.mockResolvedValueOnce(createTestApp({ sourceType: "CONTAINER" }));
        expect((await call("POST", `/apps/${APP}/git-automation`, automation)).status).toBe(400);
    });

    it("saves the pre-deploy step, an empty command removing it", async () => {
        expect((await call("POST", `/apps/${APP}/pre-deploy`, { preDeployCommand: "" })).status).toBe(200);
        expect(saved()).toMatchObject({ id: APP, preDeployCommand: null });
    });

    it("lets only admins run a privileged App, and only where the platform allows it", async () => {
        const privileged = { ...noRunAs, securityContextPrivileged: true };
        const member = appRoutesUnderTest(appSettingsRoutes, {
            ...TEST_SESSION,
            organizationRole: "member",
        } as UserSession);
        expect((await member("POST", `/apps/${APP}/container`, privileged)).status).toBe(403);
        expect((await call("POST", `/apps/${APP}/container`, privileged)).status).toBe(400);
        vi.stubEnv("FP_ENABLE_PRIVILEGED_APPS", "true");
        expect((await call("POST", `/apps/${APP}/container`, { ...privileged, containerCommand: "yarn" })).status).toBe(
            200,
        );
        expect(saved()).toMatchObject({ securityContextPrivileged: true, containerCommand: "yarn" });
    });

    it("saves resource limits, refusing no Replicas and an incomplete form", async () => {
        expect((await call("POST", `/apps/${APP}/resource-limits`, limits)).status).toBe(200);
        expect(saved()).toMatchObject({ id: APP, replicas: 2, availabilityMode: "STANDARD" });
        expect((await call("POST", `/apps/${APP}/resource-limits`, { ...limits, replicas: 0 })).status).toBe(400);
        const { availabilityMode: _mode, ...incomplete } = limits;
        expect((await call("POST", `/apps/${APP}/resource-limits`, incomplete)).status).toBe(422);
    });

    it("clears every probe's fields while the health check is off, and keeps only its own while on", async () => {
        expect((await call("POST", `/apps/${APP}/health-check`, { appId: APP, enabled: false })).status).toBe(200);
        expect(saved()).toMatchObject({ healthChechHttpGetPath: null, healthCheckTcpPort: null });
        const tcp = { appId: APP, enabled: true, probeType: "TCP", tcpPort: 5432, path: "/ready" };
        await call("POST", `/apps/${APP}/health-check`, tcp);
        expect(saved()).toMatchObject({ healthCheckTcpPort: 5432, healthChechHttpGetPath: null });
    });
});

describe("previews", () => {
    it("turns previews on in an Environment and off, and answers Preview variables as stored", async () => {
        await call("POST", `/apps/${APP}/previews`, { previewsEnabled: true, previewEnvironmentId: "staging" });
        await call("POST", `/apps/${APP}/previews`, { previewsEnabled: false, previewEnvironmentId: "staging" });
        expect(mocks.savePreviews.mock.calls).toEqual([
            [APP, "staging"],
            [APP, null],
        ]);
        const variables = { variables: "A=1", revision: "r2" };
        mocks.saveVariables.mockResolvedValue(variables);
        expect((await call("POST", `/apps/${APP}/previews/variables`, variables)).body).toEqual(variables);
        expect(mocks.saveVariables).toHaveBeenCalledWith(APP, expect.objectContaining(variables), "preview");
    });
});

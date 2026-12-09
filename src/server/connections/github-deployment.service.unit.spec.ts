const mocks = vi.hoisted(() => ({
    appDeployment: { findUnique: vi.fn(), update: vi.fn() },
    stackDeployment: { findUnique: vi.fn(), update: vi.fn() },
    stackDeploymentApp: { findUnique: vi.fn() },
    appDomain: { findFirst: vi.fn() },
    createDeployment: vi.fn(),
    createDeploymentStatus: vi.fn(),
    previewComment: vi.fn(async () => undefined),
}));
vi.mock("../adapters/db.client", () => ({
    default: {
        client: {
            appDeployment: mocks.appDeployment,
            stackDeployment: mocks.stackDeployment,
            stackDeploymentApp: mocks.stackDeploymentApp,
            appDomain: mocks.appDomain,
        },
    },
}));
vi.mock("../adapters/github-app.adapter", () => ({
    default: { createDeployment: mocks.createDeployment, createDeploymentStatus: mocks.createDeploymentStatus },
}));

vi.mock("../stacks/file/environment-preview-comment.service", () => ({
    default: { updateForStackDeployment: mocks.previewComment },
}));

import service from "./github-deployment.service";

const commit = "a".repeat(40);
const installation = (permissions: Record<string, string> = { deployments: "write", checks: "write" }) => ({
    installationId: "145980159",
    accountLogin: "acme",
    permissions,
    suspendedAt: null,
    removedAt: null,
});
const repository = {
    githubAppInstallation: installation(),
    githubRepositoryId: "42",
    githubRepositoryOwner: "acme",
    githubRepositoryName: "shop",
};
const repo = ["145980159", "42", "acme", "shop"];

function appDeployment(overrides: Record<string, unknown> = {}, app: Record<string, unknown> = {}) {
    return {
        status: "BUILDING",
        errorMessage: null,
        gitCommitHash: commit,
        githubDeploymentId: null,
        app: {
            ...repository,
            id: "app-1",
            projectId: "p-1",
            environmentId: "env-prod",
            name: "web",
            sourceType: "GITHUB",
            previewSourceAppId: null,
            environment: { name: "Production", type: "PRODUCTION" },
            domains: [{ hostname: "web.acme.fastploy.app", pathPrefix: "/" }],
            ...app,
        },
        ...overrides,
    };
}

function stackDeployment(overrides: Record<string, unknown> = {}, stack: Record<string, unknown> = {}) {
    return {
        status: "DEPLOYING",
        errorMessage: null,
        githubDeploymentId: null,
        release: { sourceCommitSha: commit },
        stack: {
            ...repository,
            id: "stack-1",
            projectId: "p-1",
            environmentId: "env-staging",
            configurationMode: "FILE",
            environment: { name: "Staging", type: "STAGING" },
            ...stack,
        },
        ...overrides,
    };
}

describe("Reporting Deployments to GitHub", () => {
    beforeEach(() => {
        vi.clearAllMocks();
        vi.stubEnv("PUBLIC_URL", "https://fastploy.example");
        mocks.stackDeploymentApp.findUnique.mockResolvedValue(null);
        mocks.createDeployment.mockResolvedValue("777");
        mocks.appDomain.findFirst.mockResolvedValue(null);
    });
    afterEach(() => vi.unstubAllEnvs());

    it("creates one GitHub deployment for an App deployed on its own, then posts each state to it", async () => {
        mocks.appDeployment.findUnique.mockResolvedValueOnce(appDeployment());
        await service.reportAppDeployment("dep-1");

        expect(mocks.createDeployment).toHaveBeenCalledWith(...repo, {
            ref: commit,
            environment: "Production / web",
            transient: false,
            production: true,
        });
        expect(mocks.appDeployment.update).toHaveBeenCalledWith({
            where: { id: "dep-1" },
            data: { githubDeploymentId: "777" },
        });
        expect(mocks.createDeploymentStatus).toHaveBeenCalledWith(...repo, "777", {
            state: "in_progress",
            description: "Building",
            environmentUrl: "https://web.acme.fastploy.app",
            logUrl: "https://fastploy.example/p-1/env-prod/app-1/deployments?logs=dep-1",
        });

        mocks.appDeployment.findUnique.mockResolvedValueOnce(
            appDeployment({ status: "APPLIED", githubDeploymentId: "777" }),
        );
        await service.reportAppDeployment("dep-1");
        expect(mocks.createDeployment).toHaveBeenCalledOnce();
        expect(mocks.createDeploymentStatus).toHaveBeenLastCalledWith(
            ...repo,
            "777",
            expect.objectContaining({ state: "success", description: "Deployed" }),
        );
    });

    it("reports a Preview as transient, and a failure with its reason", async () => {
        mocks.appDeployment.findUnique.mockResolvedValueOnce(
            appDeployment(
                { status: "ERROR", errorMessage: "Build failed: npm ci exited 1\nraw output" },
                {
                    name: "web · PR #12",
                    previewSourceAppId: "app-0",
                    environment: { name: "Preview", type: "STAGING" },
                    domains: [{ hostname: "pr-12-web.acme.fastploy.app", pathPrefix: "/api" }],
                },
            ),
        );
        await service.reportAppDeployment("dep-1");
        expect(mocks.createDeployment).toHaveBeenCalledWith(...repo, {
            ref: commit,
            environment: "Preview / web · PR #12",
            transient: true,
            production: false,
        });
        expect(mocks.createDeploymentStatus).toHaveBeenCalledWith(
            ...repo,
            "777",
            expect.objectContaining({
                state: "failure",
                description: "Build failed: npm ci exited 1",
                environmentUrl: "https://pr-12-web.acme.fastploy.app/api",
            }),
        );
    });

    it("links the dashboard when an App has no live address, and nothing without PUBLIC_URL", async () => {
        mocks.appDeployment.findUnique.mockResolvedValue(appDeployment({}, { domains: [] }));
        await service.reportAppDeployment("dep-1");
        expect(mocks.createDeploymentStatus).toHaveBeenLastCalledWith(
            ...repo,
            "777",
            expect.objectContaining({ environmentUrl: "https://fastploy.example/p-1/env-prod/app-1" }),
        );
        vi.stubEnv("PUBLIC_URL", "");
        await service.reportAppDeployment("dep-1");
        expect(mocks.createDeploymentStatus).toHaveBeenLastCalledWith(
            ...repo,
            "777",
            expect.objectContaining({ environmentUrl: undefined, logUrl: undefined }),
        );
    });

    it.each([
        ["an image App", appDeployment({}, { sourceType: "CONTAINER" })],
        ["a Deployment without a commit", appDeployment({ gitCommitHash: null })],
        ["a queued Deployment", appDeployment({ status: "PENDING" })],
        ["a replaced Deployment", appDeployment({ status: "SUPERSEDED" })],
        ["an App without its repository", appDeployment({}, { githubRepositoryName: null })],
        ["an App whose installation is gone", appDeployment({}, { githubAppInstallation: null })],
        [
            "a suspended installation",
            appDeployment({}, { githubAppInstallation: { ...installation(), suspendedAt: new Date() } }),
        ],
        ["a Deployment that no longer exists", null],
    ])("skips %s", async (_name, deployment) => {
        mocks.appDeployment.findUnique.mockResolvedValueOnce(deployment);
        await service.reportAppDeployment("dep-1");
        expect(mocks.createDeployment).not.toHaveBeenCalled();
        expect(mocks.createDeploymentStatus).not.toHaveBeenCalled();
    });

    it("leaves a Stack's Apps to their Stack Deployment", async () => {
        mocks.appDeployment.findUnique.mockResolvedValueOnce(appDeployment());
        mocks.stackDeploymentApp.findUnique.mockResolvedValueOnce({ id: "child-1" });
        await service.reportAppDeployment("dep-1");
        expect(mocks.stackDeploymentApp.findUnique).toHaveBeenCalledWith({
            where: { deploymentId: "dep-1" },
            select: { id: true },
        });
        expect(mocks.createDeployment).not.toHaveBeenCalled();
    });

    it("skips an installation without the Deployments permission and says so once", async () => {
        const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
        const withoutPermission = {
            githubAppInstallation: { ...installation({ checks: "write" }), installationId: "9" },
        };
        mocks.appDeployment.findUnique.mockResolvedValue(appDeployment({}, withoutPermission));
        await service.reportAppDeployment("dep-1");
        await service.reportAppDeployment("dep-2");
        expect(mocks.createDeployment).not.toHaveBeenCalled();
        expect(warn).toHaveBeenCalledExactlyOnceWith(
            "[GitHub] The Fastploy GitHub App on acme lacks the Deployments permission, so Deployments are not reported to GitHub there.",
        );
        warn.mockRestore();
    });

    it("reports one Deployment's states in order, so its GitHub deployment is created once", async () => {
        let saved: string | null = null;
        mocks.appDeployment.findUnique.mockImplementation(async () =>
            appDeployment({ githubDeploymentId: saved, status: saved ? "APPLIED" : "DEPLOYING" }),
        );
        mocks.appDeployment.update.mockImplementation(async ({ data }) => {
            saved = data.githubDeploymentId;
        });
        await Promise.all([service.reportAppDeployment("dep-1"), service.reportAppDeployment("dep-1")]);
        expect(mocks.createDeployment).toHaveBeenCalledOnce();
        expect(mocks.createDeploymentStatus.mock.calls.map((call) => call[5].state)).toEqual([
            "in_progress",
            "success",
        ]);
    });

    it("reports an Environment Preview as a temporary environment", async () => {
        mocks.stackDeployment.findUnique.mockResolvedValueOnce(
            stackDeployment({}, { environment: { name: "PR #12", type: "PREVIEW" } }),
        );
        mocks.appDomain.findFirst.mockResolvedValueOnce(null);
        await service.reportStackDeployment("run-1");
        // Its pull request comment says the same, for installations without the Deployments permission.
        expect(mocks.previewComment).toHaveBeenCalledWith("run-1");
        expect(mocks.createDeployment).toHaveBeenCalledWith(...repo, {
            ref: commit,
            environment: "PR #12",
            transient: true,
            production: false,
        });
    });

    it("logs what GitHub refuses and never throws", async () => {
        const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
        const refused = new Error("GitHub request failed with status 422.");
        mocks.appDeployment.findUnique.mockResolvedValueOnce(appDeployment());
        mocks.createDeployment.mockRejectedValueOnce(refused);
        await expect(service.reportAppDeployment("dep-1")).resolves.toBeUndefined();
        expect(warn).toHaveBeenCalledWith("[GitHub] Could not report App Deployment dep-1 to GitHub.", refused);
        expect(mocks.createDeploymentStatus).not.toHaveBeenCalled();
        warn.mockRestore();
    });

    it("creates one GitHub deployment per fastploy.yaml Stack Deployment, in its Environment", async () => {
        mocks.stackDeployment.findUnique.mockResolvedValueOnce(stackDeployment());
        mocks.appDomain.findFirst.mockResolvedValueOnce({ hostname: "shop.acme.com", pathPrefix: "/" });
        await service.reportStackDeployment("run-1");
        expect(mocks.appDomain.findFirst).toHaveBeenCalledWith({
            where: { status: "ACTIVE", app: { stackMemberships: { some: { stackId: "stack-1" } } } },
            orderBy: { createdAt: "asc" },
            select: { hostname: true, pathPrefix: true },
        });
        expect(mocks.createDeployment).toHaveBeenCalledWith(...repo, {
            ref: commit,
            environment: "Staging",
            transient: false,
            production: false,
        });
        expect(mocks.stackDeployment.update).toHaveBeenCalledWith({
            where: { id: "run-1" },
            data: { githubDeploymentId: "777" },
        });
        expect(mocks.createDeploymentStatus).toHaveBeenCalledWith(...repo, "777", {
            state: "in_progress",
            description: "Deploying",
            environmentUrl: "https://shop.acme.com",
            logUrl: "https://fastploy.example/p-1/env-staging/stacks/stack-1/deployments",
        });

        mocks.stackDeployment.findUnique.mockResolvedValueOnce(
            stackDeployment(
                { status: "ERROR", errorMessage: "api: The rollout failed.", githubDeploymentId: "777" },
                { environment: { name: "Production", type: "PRODUCTION" } },
            ),
        );
        await service.reportStackDeployment("run-1");
        expect(mocks.createDeployment).toHaveBeenCalledOnce();
        expect(mocks.createDeploymentStatus).toHaveBeenLastCalledWith(...repo, "777", {
            state: "failure",
            description: "api: The rollout failed.",
            environmentUrl: "https://fastploy.example/p-1/env-staging/stacks/stack-1",
            logUrl: "https://fastploy.example/p-1/env-staging/stacks/stack-1/deployments",
        });
    });

    it.each([
        ["an imported Compose Stack", stackDeployment({}, { configurationMode: "IMPORTED" })],
        ["a release without a commit", stackDeployment({ release: { sourceCommitSha: null } })],
        ["a Stack Deployment that no longer exists", null],
    ])("skips %s", async (_name, deployment) => {
        mocks.stackDeployment.findUnique.mockResolvedValueOnce(deployment);
        await service.reportStackDeployment("run-1");
        expect(mocks.createDeployment).not.toHaveBeenCalled();
        expect(mocks.createDeploymentStatus).not.toHaveBeenCalled();
    });
});

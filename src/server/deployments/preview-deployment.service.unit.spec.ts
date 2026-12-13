import { DeploymentRetryingError, ServiceException } from "@/shared/model/service.exception.model";
import dataAccess from "../adapters/db.client";
import appService from "../apps/app.service";
import appDeletionService from "../apps/app-deletion.service";
import service from "./preview-deployment.service";

vi.mock("../adapters/db.client", () => ({
    default: {
        client: {
            app: {
                findMany: vi.fn(),
                findUnique: vi.fn(),
                findUniqueOrThrow: vi.fn(),
                count: vi.fn(),
                create: vi.fn(),
                update: vi.fn(),
            },
            environment: { findFirst: vi.fn() },
            project: {
                findUnique: vi.fn(async () => ({ organizationId: "org-a" })),
                findUniqueOrThrow: vi.fn(async () => ({ organizationId: "org-a" })),
            },
        },
    },
}));
// A deploy a person waits on answers as started while it retries, as appService.requestDeploy does.
vi.mock("../apps/app.service", async () => {
    const { startedAnyway } = await import("@/shared/model/service.exception.model");
    const buildAndDeploy = vi.fn();
    return {
        default: {
            buildAndDeploy,
            save: vi.fn(),
            requestDeploy: async (...args: unknown[]) => Promise.resolve(buildAndDeploy(...args)).catch(startedAnyway),
        },
    };
});
vi.mock("../apps/app-deletion.service", () => ({ default: { deleteById: vi.fn() } }));
const domains = vi.hoisted(() => ({ save: vi.fn(), sync: vi.fn() }));
vi.mock("../domains/app-domain.service", () => ({ default: domains }));
vi.mock("../domains/generated-domain.service", () => ({
    default: { computeDomain: async (computeId: string) => `${computeId}.fastploy.app` },
}));

const handle = (payload: unknown) => service.handlePullRequest(payload, (appId) => `deployment-${appId}`);
const sha = "b".repeat(40);
const pullRequest = (action: string, headRepo = "acme/shop") => ({
    action,
    number: 12,
    installation: { id: 7 },
    pull_request: {
        title: "Add checkout",
        head: { ref: "feature/checkout", sha, repo: { full_name: headRepo } },
        base: { ref: "main", repo: { full_name: "acme/shop", name: "shop", owner: { login: "acme" } } },
    },
});
const source = {
    id: "web",
    name: "web",
    appType: "APP",
    sourceType: "GITHUB",
    projectId: "project-1",
    environmentId: "production",
    previewEnvironmentId: "preview",
    gitBranch: "main",
    githubRepositoryOwner: "acme",
    githubRepositoryName: "shop",
    dockerBuildArgs: "v1:build-args-ciphertext",
    vaultSelection: "SELECTED",
    vaultKeys: ["STRIPE_KEY"],
    deployHookIdHash: "secret-hook",
    replicas: 3,
    autoDeploy: true,
    encryptedVariables: "v1:production-variables",
    encryptedPreviewVariables: "v1:preview-variables",
    networkPolicyPeerAppIds: '["production-database"]',
    securityContextPrivileged: true,
    gitToken: "v1:git-token",
    vaultDigest: "digest",
    appPorts: [{ port: 3000, protocol: "TCP" }],
    protection: "PASSWORD",
    appBasicAuths: [{ username: "team", password: "v1:password", passwordVariable: "PREVIEW_PASSWORD" }],
    domains: [],
    stackMemberships: [] as { id: string }[],
};
const client = vi.mocked(dataAccess.client, true);

describe("Pull request previews", () => {
    beforeEach(() => {
        vi.clearAllMocks();
        client.app.findMany.mockResolvedValue([source] as never);
        client.app.findUnique.mockResolvedValue(null);
        client.app.count.mockResolvedValue(0);
        client.app.create.mockResolvedValue({ id: "preview-12" } as never);
    });

    it("never previews a fork", async () => {
        expect(await handle(pullRequest("opened", "stranger/shop"))).toBe(0);
        expect(client.app.findMany).not.toHaveBeenCalled();
    });

    it("creates the preview in the Preview Environment with Team protection, without the App's variables or build arguments, and deploys its head commit", async () => {
        expect(await handle(pullRequest("opened"))).toBe(1);
        expect(client.app.findMany).toHaveBeenCalledWith(
            expect.objectContaining({
                where: expect.objectContaining({
                    previewEnvironmentId: { not: null },
                }),
            }),
        );
        const data = client.app.create.mock.calls[0][0].data;
        expect(data).toEqual({
            appType: "APP",
            sourceType: "GITHUB",
            projectId: "project-1",
            environmentId: "preview",
            githubRepositoryOwner: "acme",
            githubRepositoryName: "shop",
            vaultSelection: "SELECTED",
            vaultKeys: ["STRIPE_KEY"],
            protection: "TEAM",
            name: "web · PR #12",
            gitBranch: "feature/checkout",
            autoDeploy: false,
            previewSourceAppId: "web",
            previewPullRequest: 12,
            appPorts: { create: [{ port: 3000, protocol: "TCP" }] },
            // The preview reads its password from its own Preview variables when it deploys.
            appBasicAuths: {
                create: [{ username: "team", password: "v1:password", passwordVariable: "PREVIEW_PASSWORD" }],
            },
        });
        expect(appService.buildAndDeploy).toHaveBeenCalledWith(
            "preview-12",
            false,
            "deployment-preview-12",
            { gitCommitHash: sha, gitCommitMessage: "Add checkout" },
            { trigger: "push", triggeredBy: null },
        );
    });

    it("counts a preview whose deploy the worker tries again as deployed", async () => {
        vi.mocked(appService.buildAndDeploy).mockRejectedValueOnce(
            new DeploymentRetryingError("deployment-preview-12", new Error("Compute Agent is offline.")),
        );
        expect(await handle(pullRequest("opened"))).toBe(1);
    });

    it("starts and stops the preview as its App does", async () => {
        const health = {
            healthCheckCommand: '["pg_isready"]',
            healthCheckStartPeriodSeconds: 60,
            healthCheckStartIntervalSeconds: 2,
            stopSignal: "SIGINT",
            stopGracePeriodSeconds: 90,
        };
        client.app.findMany.mockResolvedValue([{ ...source, ...health }] as never);
        expect(await handle(pullRequest("opened"))).toBe(1);
        expect(client.app.create.mock.calls[0][0].data).toMatchObject(health);
    });

    it("gives the preview a generated domain next to its App's, below the Preview Environment's Compute", async () => {
        client.app.findMany.mockResolvedValue([
            { ...source, domains: [{ domainId: null, hostname: "web.acme.fastploy.app", port: 3000 }] },
        ] as never);
        client.app.findUniqueOrThrow.mockResolvedValue({ environment: { computeId: "acme-2" } } as never);
        domains.save.mockResolvedValue({ id: "app-domain-12" });

        await handle(pullRequest("opened"));

        expect(domains.save).toHaveBeenCalledWith("org-a", {
            appId: "preview-12",
            hostname: "pr-12-web.acme-2.fastploy.app",
            pathPrefix: "/",
            port: 3000,
        });
        expect(domains.sync).toHaveBeenCalledWith("app-domain-12");
    });

    it("never creates a preview beside its App", async () => {
        client.app.findMany.mockResolvedValue([{ ...source, previewEnvironmentId: "production" }] as never);
        expect(await handle(pullRequest("synchronize"))).toBe(0);
        expect(client.app.create).not.toHaveBeenCalled();
        expect(appService.buildAndDeploy).not.toHaveBeenCalled();
    });

    it("follows the pull request's branch with an existing preview", async () => {
        client.app.findUnique.mockResolvedValue({
            id: "preview-12",
            environmentId: "preview",
            gitBranch: "old",
            deletionStatus: null,
        } as never);
        expect(await handle(pullRequest("synchronize"))).toBe(1);
        expect(client.app.update).toHaveBeenCalledWith({
            where: { id: "preview-12" },
            data: { gitBranch: "feature/checkout" },
        });
        expect(client.app.create).not.toHaveBeenCalled();
    });

    it.each([
        ["in an earlier Preview Environment", { environmentId: "staging", deletionStatus: null }],
        ["being deleted", { environmentId: "preview", deletionStatus: "PENDING" }],
    ])("leaves a preview %s alone", async (_case, existing) => {
        client.app.findUnique.mockResolvedValue({
            id: "preview-12",
            gitBranch: "feature/checkout",
            ...existing,
        } as never);
        expect(await handle(pullRequest("synchronize"))).toBe(0);
        expect(appService.buildAndDeploy).not.toHaveBeenCalled();
    });

    it("leaves a service of a Stack with Environment Previews to them", async () => {
        client.app.findMany.mockResolvedValue([{ ...source, stackMemberships: [{ id: "member-web" }] }] as never);
        expect(await handle(pullRequest("opened"))).toBe(0);
        expect(client.app.findMany.mock.calls[0][0]?.include).toMatchObject({
            stackMemberships: { where: { stack: { previewsEnabled: true } }, select: { id: true } },
        });
        expect(client.app.create).not.toHaveBeenCalled();
        expect(appService.buildAndDeploy).not.toHaveBeenCalled();
    });

    it("skips new previews past the limit", async () => {
        client.app.count.mockResolvedValue(5);
        expect(await handle(pullRequest("opened"))).toBe(0);
        expect(client.app.create).not.toHaveBeenCalled();
    });

    it("ignores other pull request actions", async () => {
        expect(await handle(pullRequest("labeled"))).toBe(0);
        expect(await handle({ action: "opened" })).toBe(0);
    });

    it("deletes the preview when the pull request closes", async () => {
        client.app.findMany
            .mockResolvedValueOnce([source] as never)
            .mockResolvedValueOnce([{ id: "preview-12" }] as never);
        expect(await handle(pullRequest("closed"))).toBe(1);
        expect(appDeletionService.deleteById).toHaveBeenCalledWith("preview-12");
    });
});

describe("Preview settings", () => {
    const stored = {
        sourceType: "GITHUB",
        projectId: "project-1",
        environmentId: "production",
        previewEnvironmentId: null as string | null,
        previewSourceAppId: null as string | null,
    };

    beforeEach(() => {
        vi.clearAllMocks();
        client.app.findUniqueOrThrow.mockResolvedValue(stored as never);
        client.environment.findFirst.mockResolvedValue({ type: "DEVELOPMENT" } as never);
        client.app.findMany.mockResolvedValue([{ id: "preview-3" }, { id: "preview-4" }] as never);
    });

    it("turns previews on in another Environment of the Project", async () => {
        await service.saveSettings("web", "preview");
        expect(client.environment.findFirst).toHaveBeenCalledWith({
            where: { id: "preview", projectId: "project-1", type: { not: "PREVIEW" } },
            select: { type: true },
        });
        expect(appService.save).toHaveBeenCalledWith({ id: "web", previewEnvironmentId: "preview" });
    });

    it("refuses the App's own Environment", async () => {
        await expect(service.saveSettings("web", "production")).rejects.toThrow(
            "Choose another Environment for previews. In the App's own Environment they would get its variables and reach its Apps.",
        );
        expect(appService.save).not.toHaveBeenCalled();
    });

    it("refuses a production Environment", async () => {
        client.environment.findFirst.mockResolvedValue({ type: "PRODUCTION" } as never);
        await expect(service.saveSettings("web", "production-eu")).rejects.toThrow(
            "Choose an Environment that is not production. Previews run unreviewed code with its shared variables and Zeeli Vault.",
        );
        expect(appService.save).not.toHaveBeenCalled();
    });

    it("refuses an Environment of another Project", async () => {
        client.environment.findFirst.mockResolvedValue(null);
        await expect(service.saveSettings("web", "elsewhere")).rejects.toThrow(
            "Choose an Environment of this Project.",
        );
        expect(appService.save).not.toHaveBeenCalled();
    });

    it.each([
        [{ ...stored, sourceType: "GIT" }, "Previews need a GitHub source."],
        [{ ...stored, previewSourceAppId: "web" }, "Previews follow their pull request."],
    ])("refuses Apps that cannot have previews", async (app, message) => {
        client.app.findUniqueOrThrow.mockResolvedValue(app as never);
        await expect(service.saveSettings("preview-1", "preview")).rejects.toBeInstanceOf(ServiceException);
        await expect(service.saveSettings("preview-1", "preview")).rejects.toThrow(message);
    });

    it("deletes open previews when previews move to another Environment or turn off", async () => {
        client.app.findUniqueOrThrow.mockResolvedValue({ ...stored, previewEnvironmentId: "staging" } as never);
        await service.saveSettings("web", "preview");
        expect(appDeletionService.deleteById).toHaveBeenCalledWith("preview-3");
        expect(appDeletionService.deleteById).toHaveBeenCalledWith("preview-4");

        vi.mocked(appDeletionService.deleteById).mockClear();
        await service.saveSettings("web", null);
        expect(appService.save).toHaveBeenLastCalledWith({ id: "web", previewEnvironmentId: null });
        expect(appDeletionService.deleteById).toHaveBeenCalledTimes(2);
    });

    it("keeps previews when the Preview Environment stays the same", async () => {
        client.app.findUniqueOrThrow.mockResolvedValue({ ...stored, previewEnvironmentId: "preview" } as never);
        await service.saveSettings("web", "preview");
        expect(appDeletionService.deleteById).not.toHaveBeenCalled();
    });
});

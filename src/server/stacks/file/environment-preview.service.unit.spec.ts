import { ServiceException } from "@/shared/model/service.exception.model";
import dataAccess from "../../adapters/db.client";
import githubAppService from "../../connections/github-app.service";
import environmentService from "../../projects/environment.service";
import service from "./environment-preview.service";
import commentService from "./environment-preview-comment.service";
import fileApplyService from "./file-apply.service";
import fileStackService from "./file-stack.service";

vi.mock("../../adapters/db.client", () => {
    const client = {
        stack: { findMany: vi.fn(), findUnique: vi.fn(), count: vi.fn(), create: vi.fn(), update: vi.fn() },
        stackMember: { findFirst: vi.fn() },
        environment: { findMany: vi.fn() },
        $transaction: vi.fn(),
    };
    client.$transaction.mockImplementation((work: (tx: typeof client) => unknown) => work(client));
    return { default: { client } };
});
vi.mock("./file-apply.service", () => ({ default: { copyPreviewVariables: vi.fn() } }));
vi.mock("./environment-preview-comment.service", () => ({ default: { update: vi.fn() } }));
vi.mock("../../connections/github-app.service", () => ({ default: { getPullRequest: vi.fn() } }));
vi.mock("../../projects/environment.service", () => ({
    default: { create: vi.fn(), deleteWithApps: vi.fn() },
}));
vi.mock("./file-stack.service", () => ({
    default: {
        selection: vi.fn(() => ({ githubRepositoryId: "42" })),
        getStack: vi.fn(),
        planFromGitHub: vi.fn(),
        applyOrQueue: vi.fn(),
        latestPlan: vi.fn(),
    },
}));
vi.mock("../../utils/crypto.utils", () => ({
    CryptoUtils: { encrypt: (value: string) => `enc:${value}`, decrypt: (value: string) => value.replace(/^enc:/, "") },
}));

const client = vi.mocked(dataAccess.client, true);
const head = "c".repeat(40);
const pullRequest = (action: string, headRepo = "acme/shop") => ({
    action,
    number: 12,
    installation: { id: 7 },
    pull_request: {
        title: "Add checkout",
        head: { ref: "feature/checkout", sha: "a".repeat(40), repo: { full_name: headRepo } },
        base: { ref: "main", repo: { full_name: "acme/shop", name: "shop", owner: { login: "acme" } } },
    },
});
const source = {
    id: "stack-prod",
    name: "shop",
    organizationId: "org-a",
    projectId: "project-1",
    environmentId: "env-prod",
    githubAppInstallationId: "installation-1",
    githubRepositoryId: "42",
    githubRepositoryOwner: "acme",
    githubRepositoryName: "shop",
    gitBranch: "main",
    sourcePath: "fastploy.yaml",
    environment: { computeId: "compute-1" },
};
const preview = {
    id: "stack-pr-12",
    organizationId: "org-a",
    projectId: "project-1",
    environmentId: "env-pr-12",
    environment: { deletionRequestedAt: null as Date | null },
};
const plan = (overrides = {}) => ({
    id: "plan-1",
    status: "READY",
    services: [{ service: "web", action: "create" }],
    missingSecrets: [],
    ...overrides,
});

beforeEach(() => {
    vi.clearAllMocks();
    client.stack.findMany.mockResolvedValue([source] as never);
    client.stack.findUnique.mockResolvedValue(null);
    client.stack.count.mockResolvedValue(0);
    client.stack.create.mockResolvedValue(preview as never);
    client.environment.findMany.mockResolvedValue([]);
    vi.mocked(environmentService.create).mockResolvedValue({ id: "env-pr-12" } as never);
    vi.mocked(githubAppService.getPullRequest).mockResolvedValue({
        state: "open",
        head: { sha: head, ref: "feature/checkout" },
    });
    vi.mocked(fileStackService.planFromGitHub).mockResolvedValue(plan() as never);
    vi.mocked(fileStackService.applyOrQueue).mockResolvedValue({
        stackDeploymentId: "deployment-1",
        waitingForSecrets: false,
        changed: ["web"],
    });
});

describe("Environment Previews of pull requests", () => {
    it("never previews a fork, another action, or a payload it cannot read", async () => {
        expect(await service.handlePullRequest(pullRequest("opened", "stranger/shop"))).toBe(0);
        expect(await service.handlePullRequest(pullRequest("labeled"))).toBe(0);
        expect(await service.handlePullRequest({ action: "opened" })).toBe(0);
        expect(client.stack.findMany).not.toHaveBeenCalled();
    });

    it("creates PR #12 on the Stack's Compute and deploys the pull request's head as GitHub has it now", async () => {
        expect(await service.handlePullRequest(pullRequest("opened"))).toBe(1);

        expect(client.stack.findMany.mock.calls[0][0]?.where).toMatchObject({
            configurationMode: "FILE",
            previewsEnabled: true,
            previewPullRequest: null,
            githubRepositoryOwner: "acme",
            githubRepositoryName: "shop",
            gitBranch: "main",
        });
        expect(githubAppService.getPullRequest).toHaveBeenCalledWith("org-a", { githubRepositoryId: "42" }, 12);
        expect(vi.mocked(environmentService.create).mock.calls[0].slice(0, 3)).toEqual([
            "org-a",
            "project-1",
            { name: "PR #12", type: "PREVIEW", computeId: "compute-1" },
        ]);
        expect(client.stack.create.mock.calls[0][0].data).toEqual({
            organizationId: "org-a",
            projectId: "project-1",
            environmentId: "env-pr-12",
            name: "shop",
            configurationMode: "FILE",
            sourceType: "GITHUB",
            githubAppInstallationId: "installation-1",
            githubRepositoryId: "42",
            githubRepositoryOwner: "acme",
            githubRepositoryName: "shop",
            gitBranch: "feature/checkout",
            sourcePath: "fastploy.yaml",
            previewSourceStackId: "stack-prod",
            previewPullRequest: 12,
        });
        // The head GitHub reports, not the payload's: a late delivery deploys the latest commit.
        expect(fileStackService.planFromGitHub).toHaveBeenCalledWith("org-a", "stack-pr-12", head);
        expect(fileStackService.applyOrQueue).toHaveBeenCalledWith(
            "org-a",
            "plan-1",
            expect.objectContaining({ id: "stack-pr-12" }),
            head,
        );
    });

    it("deploys a new commit in the existing preview and never creates a second one", async () => {
        client.stack.findUnique.mockResolvedValue(preview as never);

        expect(await service.handlePullRequest(pullRequest("synchronize"))).toBe(1);
        expect(await service.handlePullRequest(pullRequest("opened"))).toBe(1);

        expect(client.stack.findUnique).toHaveBeenCalledWith({
            where: {
                previewSourceStackId_previewPullRequest: { previewSourceStackId: "stack-prod", previewPullRequest: 12 },
            },
            include: { environment: { select: { deletionRequestedAt: true } } },
        });
        expect(environmentService.create).not.toHaveBeenCalled();
        expect(fileStackService.planFromGitHub).toHaveBeenCalledTimes(2);
    });

    it("deletes the preview with everything in it once the pull request is closed, whatever the event says", async () => {
        client.stack.findUnique.mockResolvedValue(preview as never);
        vi.mocked(githubAppService.getPullRequest).mockResolvedValue({
            state: "closed",
            head: { sha: head, ref: "feature/checkout" },
        });

        expect(await service.handlePullRequest(pullRequest("closed"))).toBe(0);
        client.stack.findUnique.mockResolvedValue(null);
        expect(await service.handlePullRequest(pullRequest("synchronize"))).toBe(0);

        expect(environmentService.deleteWithApps).toHaveBeenCalledExactlyOnceWith("env-pr-12");
        expect(environmentService.create).not.toHaveBeenCalled();
        expect(fileStackService.planFromGitHub).not.toHaveBeenCalled();
    });

    it("leaves a preview that is being deleted alone, and does not delete it twice", async () => {
        client.stack.findUnique.mockResolvedValue({
            ...preview,
            environment: { deletionRequestedAt: new Date() },
        } as never);

        expect(await service.handlePullRequest(pullRequest("reopened"))).toBe(0);
        vi.mocked(githubAppService.getPullRequest).mockResolvedValue({
            state: "closed",
            head: { sha: head, ref: "x" },
        });
        expect(await service.handlePullRequest(pullRequest("closed"))).toBe(0);

        expect(fileStackService.planFromGitHub).not.toHaveBeenCalled();
        expect(environmentService.deleteWithApps).not.toHaveBeenCalled();
    });

    it("skips new previews past the limit", async () => {
        client.stack.count.mockResolvedValue(5);
        const log = vi.spyOn(console, "log").mockImplementation(() => undefined);

        expect(await service.handlePullRequest(pullRequest("opened"))).toBe(0);

        expect(client.stack.count).toHaveBeenCalledWith({
            where: { previewSourceStackId: "stack-prod", environment: { deletionRequestedAt: null } },
        });
        expect(environmentService.create).not.toHaveBeenCalled();
        expect(log).toHaveBeenCalledWith("[EnvironmentPreviews] shop has 5 previews. Skipping pull request #12.");
    });

    it("gives up quietly when another delivery created the preview first", async () => {
        vi.mocked(environmentService.create).mockRejectedValue(
            new ServiceException("An Environment with this name already exists in the Project."),
        );
        const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);

        expect(await service.handlePullRequest(pullRequest("opened"))).toBe(0);

        expect(warn).toHaveBeenCalledWith(
            "[EnvironmentPreviews] No preview for pull request #12: An Environment with this name already exists in the Project.",
        );
        expect(fileStackService.planFromGitHub).not.toHaveBeenCalled();
    });

    it("logs one Stack's failure and previews the others", async () => {
        client.stack.findMany.mockResolvedValue([source, { ...source, id: "stack-eu" }] as never);
        vi.mocked(githubAppService.getPullRequest).mockRejectedValueOnce(new Error("GitHub is down"));
        const error = vi.spyOn(console, "error").mockImplementation(() => undefined);

        expect(await service.handlePullRequest(pullRequest("opened"))).toBe(1);

        expect(error).toHaveBeenCalledWith(
            "[EnvironmentPreviews] Pull request #12 of Stack stack-prod failed.",
            expect.any(Error),
        );
    });

    it.each([
        ["invalid", plan({ status: "INVALID" })],
        ["blocked", plan({ services: [{ service: "db", action: "blocked" }] })],
    ])("applies nothing when the plan is %s", async (_case, planned) => {
        vi.mocked(fileStackService.planFromGitHub).mockResolvedValue(planned as never);
        expect(await service.handlePullRequest(pullRequest("opened"))).toBe(0);
        expect(fileStackService.applyOrQueue).not.toHaveBeenCalled();
    });

    it("gives services that exist their Preview variables before planning, so changed ones deploy", async () => {
        expect(await service.handlePullRequest(pullRequest("opened"))).toBe(1);

        expect(fileApplyService.copyPreviewVariables).toHaveBeenCalledExactlyOnceWith("stack-prod", "stack-pr-12");
        expect(vi.mocked(fileApplyService.copyPreviewVariables).mock.invocationCallOrder[0]).toBeLessThan(
            vi.mocked(fileStackService.planFromGitHub).mock.invocationCallOrder[0],
        );
        expect(fileStackService.applyOrQueue).toHaveBeenCalledTimes(1);
    });

    it("plans and applies once more when the plan counted secrets new services had not received yet", async () => {
        vi.mocked(fileStackService.applyOrQueue)
            .mockResolvedValueOnce({ waitingForSecrets: true, changed: ["web"] })
            .mockResolvedValueOnce({ stackDeploymentId: "deployment-2", waitingForSecrets: false, changed: [] });

        expect(await service.handlePullRequest(pullRequest("opened"))).toBe(1);

        expect(fileStackService.planFromGitHub).toHaveBeenCalledTimes(2);
        expect(fileStackService.applyOrQueue).toHaveBeenCalledTimes(2);
    });

    it("waits like any plan when services miss secrets their Preview variables do not have", async () => {
        vi.mocked(fileStackService.planFromGitHub).mockResolvedValue(
            plan({ missingSecrets: [{ service: "web", names: ["STRIPE_KEY"] }] }) as never,
        );
        vi.mocked(fileStackService.applyOrQueue).mockResolvedValue({ waitingForSecrets: true, changed: ["web"] });

        expect(await service.handlePullRequest(pullRequest("opened"))).toBe(0);
        expect(fileStackService.applyOrQueue).toHaveBeenCalledTimes(2);
        expect(commentService.update).toHaveBeenCalledWith("stack-pr-12");
    });
});

describe("Environment Previews waiting for Preview variables", () => {
    const waiting = [{ service: "web", names: ["STRIPE_KEY"] }];

    beforeEach(() => {
        client.stackMember.findFirst.mockResolvedValue({ serviceName: "web", stack: source } as never);
        client.stack.findMany.mockResolvedValue([
            { id: "stack-pr-12", previewPullRequest: 12 },
            { id: "stack-pr-13", previewPullRequest: 13 },
        ] as never);
        client.stack.findUnique.mockResolvedValue(preview as never);
        vi.mocked(fileStackService.latestPlan).mockImplementation(
            async (_organizationId, stackId) =>
                plan({ missingSecrets: stackId === "stack-pr-12" ? waiting : [] }) as never,
        );
    });

    it("deploys again only the previews of the App's Stack that wait for its service's Preview variables", async () => {
        expect(await service.retryWaiting("app-web")).toBe(1);

        expect(client.stackMember.findFirst).toHaveBeenCalledWith(
            expect.objectContaining({
                where: {
                    appId: "app-web",
                    stack: { configurationMode: "FILE", previewsEnabled: true, previewPullRequest: null },
                },
            }),
        );
        expect(githubAppService.getPullRequest).toHaveBeenCalledExactlyOnceWith("org-a", expect.anything(), 12);
        expect(fileStackService.applyOrQueue).toHaveBeenCalledTimes(1);
        expect(commentService.update).toHaveBeenCalledWith("stack-pr-12");
    });

    it("does nothing for an App without previews, and never rejects", async () => {
        client.stackMember.findFirst.mockResolvedValueOnce(null);
        expect(await service.retryWaiting("app-web")).toBe(0);
        expect(client.stack.findMany).not.toHaveBeenCalled();

        vi.spyOn(console, "error").mockImplementation(() => undefined);
        client.stackMember.findFirst.mockRejectedValueOnce(new Error("Database down"));
        expect(await service.retryWaiting("app-web")).toBe(0);
        expect(console.error).toHaveBeenCalled();
    });
});

describe("Environment Previews setting", () => {
    beforeEach(() => {
        vi.mocked(fileStackService.getStack).mockResolvedValue({
            ...source,
            previewPullRequest: null,
        } as never);
        client.stack.findMany.mockResolvedValue([
            { environmentId: "env-pr-3" },
            { environmentId: "env-pr-4" },
        ] as never);
    });

    it("turns previews on", async () => {
        await service.setEnabled("org-a", "stack-prod", true);
        expect(fileStackService.getStack).toHaveBeenCalledWith("org-a", "stack-prod");
        expect(client.stack.update).toHaveBeenCalledWith({
            where: { id: "stack-prod" },
            data: { previewsEnabled: true },
        });
        expect(environmentService.deleteWithApps).not.toHaveBeenCalled();
    });

    it("turns previews off and deletes the open ones", async () => {
        await service.setEnabled("org-a", "stack-prod", false);
        expect(client.stack.update).toHaveBeenCalledWith({
            where: { id: "stack-prod" },
            data: { previewsEnabled: false },
        });
        expect(client.stack.findMany).toHaveBeenCalledWith({
            where: { previewSourceStackId: "stack-prod", environment: { deletionRequestedAt: null } },
            select: { environmentId: true },
        });
        expect(vi.mocked(environmentService.deleteWithApps).mock.calls).toEqual([["env-pr-3"], ["env-pr-4"]]);
    });

    it("refuses previews of an Environment Preview", async () => {
        vi.mocked(fileStackService.getStack).mockResolvedValue({ ...source, previewPullRequest: 12 } as never);
        await expect(service.setEnabled("org-a", "stack-pr-12", true)).rejects.toThrow(
            "An Environment Preview follows its pull request and has no previews.",
        );
        expect(client.stack.update).not.toHaveBeenCalled();
    });
});

describe("Environment Previews reconciliation", () => {
    const open = { ...preview, previewPullRequest: 12, previewSourceStack: { previewsEnabled: true } };

    it("deletes previews whose pull request closed or whose Stack no longer has previews or follows the file, and keeps open ones", async () => {
        client.stack.findMany.mockResolvedValue([
            open,
            { ...open, id: "stack-pr-13", environmentId: "env-pr-13", previewPullRequest: 13 },
            { ...open, id: "stack-pr-14", environmentId: "env-pr-14", previewSourceStack: { previewsEnabled: false } },
            { ...open, id: "stack-pr-15", environmentId: "env-pr-15", previewSourceStack: null },
        ] as never);
        client.environment.findMany.mockResolvedValue([{ id: "env-pr-9" }] as never);
        vi.mocked(githubAppService.getPullRequest).mockImplementation(async (_organizationId, _selection, number) => ({
            state: number === 13 ? "closed" : "open",
            head: { sha: head, ref: "feature" },
        }));

        await service.reconcile();

        expect(client.stack.findMany).toHaveBeenCalledWith({
            where: { previewPullRequest: { not: null }, environment: { deletionRequestedAt: null } },
            include: { previewSourceStack: { select: { previewsEnabled: true } } },
        });
        expect(client.environment.findMany).toHaveBeenCalledWith({
            where: { type: "PREVIEW", deletionRequestedAt: null, stacks: { none: {} } },
            select: { id: true },
        });
        expect(vi.mocked(environmentService.deleteWithApps).mock.calls).toHaveLength(4);
        expect(vi.mocked(environmentService.deleteWithApps).mock.calls).toEqual(
            expect.arrayContaining([["env-pr-9"], ["env-pr-13"], ["env-pr-14"], ["env-pr-15"]]),
        );
        expect(githubAppService.getPullRequest).toHaveBeenCalledTimes(2);
    });

    it("logs a preview it could not check and goes on, and never rejects", async () => {
        client.stack.findMany.mockResolvedValueOnce([
            open,
            { ...open, id: "stack-pr-13", environmentId: "env-pr-13", previewPullRequest: 13 },
        ] as never);
        vi.mocked(githubAppService.getPullRequest)
            .mockRejectedValueOnce(new Error("GitHub is down"))
            .mockResolvedValueOnce({ state: "closed", head: { sha: head, ref: "feature" } });
        const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
        const error = vi.spyOn(console, "error").mockImplementation(() => undefined);

        await service.reconcile();
        expect(warn).toHaveBeenCalledWith(
            "[EnvironmentPreviews] Could not check the pull request of Stack stack-pr-12.",
            expect.any(Error),
        );
        expect(environmentService.deleteWithApps).toHaveBeenCalledExactlyOnceWith("env-pr-13");

        client.stack.findMany.mockRejectedValueOnce(new Error("db down"));
        await expect(service.reconcile()).resolves.toBeUndefined();
        expect(error).toHaveBeenCalledWith("[EnvironmentPreviews] Reconciliation failed.", expect.any(Error));
    });
});

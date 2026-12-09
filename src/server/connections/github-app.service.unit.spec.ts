const mocks = vi.hoisted(() => ({
    findFirst: vi.fn(),
    markRemoved: vi.fn(),
    findUnique: vi.fn(),
    upsert: vi.fn(),
    stateFindFirst: vi.fn(),
    stateUpdateMany: vi.fn(),
    listRepositories: vi.fn(),
    createInstallationToken: vi.fn(),
    exchangeUserCode: vi.fn(),
    userCanAccessInstallation: vi.fn(),
    getInstallation: vi.fn(),
    findMany: vi.fn(),
    createCheckRun: vi.fn(),
    sameFolders: vi.fn(),
    getCommitMessage: vi.fn(),
    getPullRequest: vi.fn(),
    getBranchHead: vi.fn(),
}));

vi.mock("../adapters/db.client", () => ({
    default: {
        client: {
            gitHubAppInstallation: {
                findFirst: mocks.findFirst,
                findUnique: mocks.findUnique,
                findMany: mocks.findMany,
                upsert: mocks.upsert,
            },
            gitHubIntegrationState: {
                findFirst: mocks.stateFindFirst,
            },
            $transaction: async (callback: (tx: unknown) => unknown) =>
                await callback({
                    gitHubAppInstallation: {
                        findUnique: mocks.findUnique,
                        upsert: mocks.upsert,
                    },
                    gitHubIntegrationState: {
                        updateMany: mocks.stateUpdateMany,
                    },
                }),
        },
    },
}));

vi.mock("./github-installation.service", () => ({ default: { markRemoved: mocks.markRemoved } }));
vi.mock("../adapters/github-app.adapter", async (importOriginal) => ({
    GitHubRequestError: (await importOriginal<typeof import("../adapters/github-app.adapter")>()).GitHubRequestError,
    default: {
        listRepositories: mocks.listRepositories,
        createInstallationToken: mocks.createInstallationToken,
        exchangeUserCode: mocks.exchangeUserCode,
        userCanAccessInstallation: mocks.userCanAccessInstallation,
        getInstallation: mocks.getInstallation,
        createCheckRun: mocks.createCheckRun,
        sameFolders: mocks.sameFolders,
        getCommitMessage: mocks.getCommitMessage,
        getPullRequest: mocks.getPullRequest,
        getBranchHead: mocks.getBranchHead,
    },
}));

import { GitHubRequestError } from "../adapters/github-app.adapter";
import githubAppService from "./github-app.service";

describe("GitHubAppService organization boundary", () => {
    beforeEach(() => vi.clearAllMocks());

    it("scopes repository access to the active Organization installation", async () => {
        mocks.findFirst.mockResolvedValue({
            id: "installation-record",
            installationId: "145980159",
            suspendedAt: null,
        });
        mocks.listRepositories.mockResolvedValue([
            {
                id: 123,
                name: "deployment-fixture",
                full_name: "Fastploy/deployment-fixture",
                private: true,
                default_branch: "main",
                owner: { login: "Fastploy" },
            },
        ]);

        await expect(githubAppService.listRepositories("org-a", "installation-record")).resolves.toEqual([
            expect.objectContaining({ id: "123", fullName: "Fastploy/deployment-fixture" }),
        ]);
        expect(mocks.findFirst).toHaveBeenCalledWith({
            where: { id: "installation-record", organizationId: "org-a" },
        });
    });

    it("rejects an installation ID owned by another Organization", async () => {
        mocks.findFirst.mockResolvedValue(null);

        await expect(githubAppService.listRepositories("org-b", "installation-record")).rejects.toThrow(
            "GitHub installation not found.",
        );
        expect(mocks.listRepositories).not.toHaveBeenCalled();
    });

    it("requests a token scoped to one repository", async () => {
        mocks.findFirst.mockResolvedValue({
            id: "installation-record",
            installationId: "145980159",
            suspendedAt: null,
        });
        mocks.listRepositories.mockResolvedValue([
            {
                id: 123,
                name: "deployment-fixture",
                full_name: "Fastploy/deployment-fixture",
                private: true,
                default_branch: "main",
                owner: { login: "Fastploy" },
            },
        ]);
        mocks.createInstallationToken.mockResolvedValue("ghs_repository_token");

        await expect(
            githubAppService.getRepositoryCredentials("org-a", {
                githubAppInstallationId: "installation-record",
                githubRepositoryId: "123",
                githubRepositoryOwner: "Fastploy",
                githubRepositoryName: "deployment-fixture",
            }),
        ).resolves.toEqual({
            gitUrl: "https://github.com/Fastploy/deployment-fixture.git",
            username: "x-access-token",
            token: "ghs_repository_token",
        });
        expect(mocks.createInstallationToken).toHaveBeenCalledWith("145980159", "123");
    });

    it("rejects forged repository coordinates before issuing a token", async () => {
        mocks.findFirst.mockResolvedValue({
            id: "installation-record",
            installationId: "145980159",
            accountLogin: "team",
            suspendedAt: null,
        });
        mocks.listRepositories.mockResolvedValue([
            {
                id: 123,
                name: "repo",
                full_name: "team/repo",
                private: true,
                default_branch: "main",
                owner: { login: "team" },
            },
        ]);
        await expect(
            githubAppService.getRepositoryCredentials("org-a", {
                githubAppInstallationId: "installation-record",
                githubRepositoryId: "123",
                githubRepositoryOwner: "attacker",
                githubRepositoryName: "repo",
            }),
        ).rejects.toThrow(
            "The Fastploy GitHub App on team cannot reach attacker/repo. Add the repository to its access in GitHub.",
        );
        expect(mocks.createInstallationToken).not.toHaveBeenCalled();
    });

    it("marks an installation GitHub no longer has as uninstalled, and says how to get it back", async () => {
        mocks.findFirst.mockResolvedValue({
            id: "installation-record",
            installationId: "145980159",
            accountLogin: "team",
            suspendedAt: null,
        });
        mocks.listRepositories.mockRejectedValue(new GitHubRequestError(404));
        await expect(githubAppService.listRepositories("org-a", "installation-record")).rejects.toThrow(
            "The Fastploy GitHub App was uninstalled from team. Install it again under Settings, Integrations.",
        );
        expect(mocks.markRemoved).toHaveBeenCalledWith("145980159");
        mocks.listRepositories.mockRejectedValue(new GitHubRequestError(502));
        await expect(githubAppService.listRepositories("org-a", "installation-record")).rejects.toThrow("502");
    });

    it("does not link a callback installation the authorized GitHub user cannot access", async () => {
        mocks.stateFindFirst.mockResolvedValue({ id: "state-id", organizationId: "org-a" });
        mocks.stateUpdateMany.mockResolvedValue({ count: 1 });
        mocks.exchangeUserCode.mockResolvedValue("ghu_user_token");
        mocks.userCanAccessInstallation.mockResolvedValue(false);

        await expect(
            githubAppService.completeInstallation({
                state: "callback-state",
                code: "oauth-code",
                installationId: "145980159",
                userId: "user-a",
                redirectUri: "https://dev.fastploy.com/api/v1/integrations/github/oauth/callback",
            }),
        ).rejects.toThrow("does not belong to the authorized GitHub user");
        expect(mocks.getInstallation).not.toHaveBeenCalled();
        expect(mocks.upsert).not.toHaveBeenCalled();
        expect(mocks.stateUpdateMany).not.toHaveBeenCalled();
    });

    it("does not reassign an installation during a concurrent Organization callback", async () => {
        mocks.stateFindFirst.mockResolvedValue({ id: "state-id", organizationId: "org-a" });
        mocks.stateUpdateMany.mockResolvedValue({ count: 1 });
        mocks.exchangeUserCode.mockResolvedValue("ghu_user_token");
        mocks.userCanAccessInstallation.mockResolvedValue(true);
        mocks.getInstallation.mockResolvedValue({
            id: 145980159,
            account: { login: "Fastploy", type: "Organization" },
            repository_selection: "selected",
            permissions: { contents: "read" },
            suspended_at: null,
        });
        mocks.findUnique.mockResolvedValue(null);
        mocks.upsert.mockResolvedValue({ organizationId: "org-b" });

        await expect(
            githubAppService.completeInstallation({
                state: "callback-state",
                code: "oauth-code",
                installationId: "145980159",
                userId: "user-a",
                redirectUri: "https://dev.fastploy.com/api/v1/integrations/github/oauth/callback",
            }),
        ).rejects.toThrow("already connected to another Organization");
    });
});

describe("GitHubAppService for fastploy.yaml", () => {
    beforeEach(() => vi.clearAllMocks());

    it("finds a repository by the owner and name a git remote gives, whatever their case", async () => {
        mocks.findMany.mockResolvedValue([{ id: "first" }, { id: "second" }]);
        mocks.findFirst.mockImplementation(async ({ where }: { where: { id: string } }) => ({
            id: where.id,
            installationId: where.id === "first" ? "1" : "2",
            suspendedAt: null,
            removedAt: null,
        }));
        mocks.listRepositories.mockImplementation(async (installationId: string) =>
            installationId === "2"
                ? [
                      {
                          id: 42,
                          name: "Shop",
                          full_name: "Acme/Shop",
                          private: true,
                          default_branch: "trunk",
                          owner: { login: "Acme" },
                      },
                  ]
                : [],
        );

        await expect(githubAppService.findRepository("org-a", "acme", "shop")).resolves.toEqual({
            githubAppInstallationId: "second",
            githubRepositoryId: "42",
            githubRepositoryOwner: "Acme",
            githubRepositoryName: "Shop",
            defaultBranch: "trunk",
        });
        expect(mocks.findMany).toHaveBeenCalledWith({
            where: { organizationId: "org-a", suspendedAt: null, removedAt: null },
            select: { id: true },
        });
        await expect(githubAppService.findRepository("org-a", "acme", "missing")).resolves.toBeUndefined();
    });

    it("posts a check through the installation that reaches the repository", async () => {
        mocks.findFirst.mockResolvedValue({ id: "record", installationId: "7", suspendedAt: null, removedAt: null });
        mocks.listRepositories.mockResolvedValue([
            {
                id: 42,
                name: "shop",
                full_name: "acme/shop",
                private: false,
                default_branch: "main",
                owner: { login: "acme" },
            },
        ]);
        const check = {
            headSha: "a".repeat(40),
            name: "Fastploy plan",
            conclusion: "success" as const,
            title: "t",
            summary: "s",
        };
        await githubAppService.createCheckRun(
            "org-a",
            {
                githubAppInstallationId: "record",
                githubRepositoryId: "42",
                githubRepositoryOwner: "acme",
                githubRepositoryName: "shop",
            },
            check,
        );
        expect(mocks.createCheckRun).toHaveBeenCalledWith("7", "42", "acme", "shop", check);
    });

    it("reads a pull request through the installation that reaches the repository", async () => {
        mocks.findFirst.mockResolvedValue({ id: "record", installationId: "7", suspendedAt: null, removedAt: null });
        mocks.listRepositories.mockResolvedValue([
            {
                id: 42,
                name: "shop",
                full_name: "acme/shop",
                private: false,
                default_branch: "main",
                owner: { login: "acme" },
            },
        ]);
        const pullRequest = { state: "open", head: { sha: "a".repeat(40), ref: "feature" } };
        mocks.getPullRequest.mockResolvedValue(pullRequest);
        const selection = {
            githubAppInstallationId: "record",
            githubRepositoryId: "42",
            githubRepositoryOwner: "acme",
            githubRepositoryName: "shop",
        };

        await expect(githubAppService.getPullRequest("org-a", selection, 12)).resolves.toEqual(pullRequest);
        expect(mocks.getPullRequest).toHaveBeenCalledWith("7", "42", "acme", "shop", 12);
    });

    it("reads a commit's message through the installation, and answers empty when GitHub cannot say", async () => {
        const selection = {
            githubAppInstallationId: "record",
            githubRepositoryId: "42",
            githubRepositoryOwner: "acme",
            githubRepositoryName: "shop",
        };
        mocks.findFirst.mockResolvedValue({ id: "record", installationId: "7", suspendedAt: null, removedAt: null });
        mocks.listRepositories.mockResolvedValue([
            {
                id: 42,
                name: "shop",
                full_name: "acme/shop",
                private: false,
                default_branch: "main",
                owner: { login: "acme" },
            },
        ]);
        mocks.getCommitMessage.mockResolvedValue("Add the pricing page");
        await expect(githubAppService.commitMessage("org-a", selection, "abc123")).resolves.toBe(
            "Add the pricing page",
        );
        expect(mocks.getCommitMessage).toHaveBeenCalledWith("7", "42", "acme", "shop", "abc123");

        const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
        mocks.getCommitMessage.mockRejectedValue(new GitHubRequestError(404));
        await expect(githubAppService.commitMessage("org-a", selection, "abc123")).resolves.toBe("");
        expect(warn.mock.calls[0][0]).toBe("[GitHubApp] Could not read the message of commit abc123.");
        warn.mockRestore();
    });

    it("compares folders at two commits through the installation, and counts anything it cannot tell as a change", async () => {
        const selection = {
            githubAppInstallationId: "record",
            githubRepositoryId: "42",
            githubRepositoryOwner: "acme",
            githubRepositoryName: "shop",
        };
        const same = () => githubAppService.sameFolders("org-a", selection, ["base", "head"], ["apps/web"]);
        mocks.findFirst.mockResolvedValue({ id: "record", installationId: "7", suspendedAt: null, removedAt: null });
        mocks.listRepositories.mockResolvedValue([
            {
                id: 42,
                name: "shop",
                full_name: "acme/shop",
                private: false,
                default_branch: "main",
                owner: { login: "acme" },
            },
        ]);
        mocks.sameFolders.mockResolvedValue(true);
        await expect(same()).resolves.toBe(true);
        expect(mocks.sameFolders).toHaveBeenCalledWith("7", "42", "acme", "shop", ["base", "head"], ["apps/web"]);

        const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
        mocks.sameFolders.mockRejectedValue(new GitHubRequestError(502));
        await expect(same()).resolves.toBe(false);
        mocks.findFirst.mockResolvedValue(null);
        await expect(same()).resolves.toBe(false);
        expect(warn).toHaveBeenCalledTimes(2);
        expect(warn.mock.calls[0][0]).toBe("[GitHubApp] Could not compare apps/web at base and head.");
        warn.mockRestore();
    });

    it("reads a branch's head through the Organization's installation, and nothing when GitHub cannot say", async () => {
        const app = {
            sourceType: "GITHUB",
            gitBranch: "main",
            githubAppInstallationId: "record",
            githubRepositoryId: "42",
            githubRepositoryOwner: "acme",
            githubRepositoryName: "shop",
        };
        mocks.findFirst.mockResolvedValue({ id: "record", installationId: "7", suspendedAt: null, removedAt: null });
        mocks.getBranchHead.mockResolvedValue("b".repeat(40));
        await expect(githubAppService.getBranchHead("org-a", app)).resolves.toBe("b".repeat(40));
        expect(mocks.findFirst).toHaveBeenCalledWith({ where: { id: "record", organizationId: "org-a" } });
        expect(mocks.getBranchHead).toHaveBeenCalledWith("7", "42", "acme", "shop", "main");

        // Only an App built from a GitHub branch has one to read.
        mocks.getBranchHead.mockClear();
        await expect(githubAppService.getBranchHead("org-a", { ...app, sourceType: "GIT" })).resolves.toBeUndefined();
        await expect(githubAppService.getBranchHead("org-a", { ...app, gitBranch: null })).resolves.toBeUndefined();
        expect(mocks.getBranchHead).not.toHaveBeenCalled();

        const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
        mocks.getBranchHead.mockRejectedValue(new GitHubRequestError(403));
        await expect(githubAppService.getBranchHead("org-a", app)).resolves.toBeUndefined();
        mocks.findFirst.mockResolvedValue(null);
        await expect(githubAppService.getBranchHead("org-a", app)).resolves.toBeUndefined();
        expect(warn.mock.calls[0][0]).toBe(
            "[GitHubApp] Could not read the head of acme/shop@main: GitHub request failed with status 403.",
        );
        warn.mockRestore();
    });
});

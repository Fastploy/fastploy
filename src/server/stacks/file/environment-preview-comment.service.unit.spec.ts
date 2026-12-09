import dataAccess from "../../adapters/db.client";
import githubAppAdapter from "../../adapters/github-app.adapter";
import service from "./environment-preview-comment.service";

vi.mock("../../adapters/db.client", () => ({
    default: {
        client: {
            stack: { findUnique: vi.fn(), update: vi.fn(), updateMany: vi.fn() },
            stackDeployment: { findUnique: vi.fn() },
            appDomain: { findFirst: vi.fn() },
        },
    },
}));
vi.mock("../../adapters/github-app.adapter", () => ({ default: { writePullRequestComment: vi.fn() } }));
vi.mock("../../utils/public-origin.utils", () => ({ configuredPublicOrigin: () => "https://app.fastploy.test" }));

const client = vi.mocked(dataAccess.client, true);
const preview = (overrides = {}) => ({
    projectId: "p-1",
    environmentId: "env-pr-12",
    previewPullRequest: 12,
    previewCommentId: null as string | null,
    githubRepositoryId: "42",
    githubRepositoryOwner: "acme",
    githubRepositoryName: "shop",
    githubAppInstallation: {
        installationId: "7",
        permissions: { pull_requests: "write" },
        suspendedAt: null,
        removedAt: null,
    },
    previewSourceStack: { environment: { name: "Production", slug: "production" } },
    drafts: [{ planJson: { missingSecrets: [{ service: "site", names: ["API_TOKEN"] }] } }],
    deployments: [],
    ...overrides,
});

beforeEach(() => {
    vi.clearAllMocks();
    client.appDomain.findFirst.mockResolvedValue(null);
    client.stack.updateMany.mockResolvedValue({ count: 1 });
    vi.mocked(githubAppAdapter.writePullRequestComment).mockResolvedValue("comment-1");
});

it("lets only the writer that claims the comment post it; the other edits it once its ID is stored", async () => {
    vi.useFakeTimers();
    client.stack.findUnique
        .mockResolvedValueOnce(preview() as never)
        .mockResolvedValueOnce({ previewCommentId: "pending:1" } as never)
        .mockResolvedValueOnce({ previewCommentId: "comment-9" } as never);
    client.stack.updateMany.mockResolvedValueOnce({ count: 0 });
    vi.mocked(githubAppAdapter.writePullRequestComment).mockResolvedValueOnce("comment-9");

    const written = service.update("stack-pr-12");
    await vi.advanceTimersByTimeAsync(2000);
    await written;
    vi.useRealTimers();

    expect(client.stack.updateMany).toHaveBeenCalledWith({
        where: { id: "stack-pr-12", previewCommentId: null },
        data: { previewCommentId: expect.stringMatching(/^pending:\d+$/) },
    });
    expect(githubAppAdapter.writePullRequestComment).toHaveBeenCalledExactlyOnceWith(
        "7",
        "42",
        "acme",
        "shop",
        expect.objectContaining({ commentId: "comment-9" }),
    );
    expect(client.stack.update).not.toHaveBeenCalled();
});

it("takes over a claim whose writer never stored the comment", async () => {
    client.stack.findUnique.mockResolvedValue(preview({ previewCommentId: "pending:0" }) as never);

    await service.update("stack-pr-12");

    expect(client.stack.updateMany).toHaveBeenCalledWith({
        where: { id: "stack-pr-12", previewCommentId: "pending:0" },
        data: { previewCommentId: expect.stringMatching(/^pending:\d+$/) },
    });
    expect(githubAppAdapter.writePullRequestComment).toHaveBeenCalledWith(
        "7",
        "42",
        "acme",
        "shop",
        expect.objectContaining({ commentId: null }),
    );
    expect(client.stack.update).toHaveBeenCalledWith({
        where: { id: "stack-pr-12" },
        data: { previewCommentId: "comment-1" },
    });
});

it("posts one comment that names the Preview variables the preview waits for, and keeps its ID", async () => {
    client.stack.findUnique.mockResolvedValue(preview() as never);

    await service.update("stack-pr-12");

    expect(githubAppAdapter.writePullRequestComment).toHaveBeenCalledExactlyOnceWith("7", "42", "acme", "shop", {
        pullRequest: 12,
        commentId: null,
        body: expect.stringContaining("`fastploy env set API_TOKEN --service site --preview --environment production`"),
        marker: "fastploy-environment-preview stack-pr-12",
    });
    expect(client.stack.update).toHaveBeenCalledWith({
        where: { id: "stack-pr-12" },
        data: { previewCommentId: "comment-1" },
    });
});

it("edits that comment once the preview runs, with its address", async () => {
    client.stack.findUnique.mockResolvedValue(
        preview({
            previewCommentId: "comment-1",
            drafts: [{ planJson: { missingSecrets: [] } }],
            deployments: [{ status: "DEPLOYED", errorMessage: null, release: { sourceCommitSha: "a".repeat(40) } }],
        }) as never,
    );
    client.appDomain.findFirst.mockResolvedValue({ hostname: "web.pr-12.acme.fastploy.app", pathPrefix: "/" } as never);

    await service.update("stack-pr-12");

    expect(githubAppAdapter.writePullRequestComment).toHaveBeenCalledWith("7", "42", "acme", "shop", {
        pullRequest: 12,
        commentId: "comment-1",
        body: "**Fastploy Environment Preview**\n\nRunning `aaaaaaa` at https://web.pr-12.acme.fastploy.app",
        marker: "fastploy-environment-preview stack-pr-12",
    });
    expect(client.stack.update).not.toHaveBeenCalled();
});

it("links the preview's page when it has no address yet", async () => {
    client.stack.findUnique.mockResolvedValue(
        preview({
            drafts: [],
            deployments: [{ status: "ERROR", errorMessage: "It failed.", release: { sourceCommitSha: null } }],
        }) as never,
    );
    await service.update("stack-pr-12");
    expect(vi.mocked(githubAppAdapter.writePullRequestComment).mock.calls[0][4].body).toContain(
        "failed: It failed. Details: https://app.fastploy.test/p-1/env-pr-12/stacks/stack-pr-12",
    );
});

it.each([
    ["not a preview", { previewPullRequest: null }],
    [
        "an installation without Pull requests write",
        { githubAppInstallation: { ...preview().githubAppInstallation, permissions: { pull_requests: "read" } } },
    ],
    [
        "a suspended installation",
        { githubAppInstallation: { ...preview().githubAppInstallation, suspendedAt: new Date() } },
    ],
    ["no repository", { githubRepositoryId: null }],
    ["nothing to say yet", { drafts: [], deployments: [] }],
])("writes nothing for %s", async (_case, overrides) => {
    client.stack.findUnique.mockResolvedValue(preview(overrides) as never);
    await service.update("stack-pr-12");
    expect(githubAppAdapter.writePullRequestComment).not.toHaveBeenCalled();
});

it("comments on the preview a Stack Deployment belongs to, only logs what fails, and never rejects", async () => {
    client.stackDeployment.findUnique.mockResolvedValueOnce({
        stack: { id: "stack-prod", previewPullRequest: null },
    } as never);
    await service.updateForStackDeployment("run-prod");
    expect(client.stack.findUnique).not.toHaveBeenCalled();

    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    client.stackDeployment.findUnique.mockResolvedValueOnce({
        stack: { id: "stack-pr-12", previewPullRequest: 12 },
    } as never);
    client.stack.findUnique.mockResolvedValue(
        preview({ githubAppInstallation: { ...preview().githubAppInstallation, permissions: null } }) as never,
    );
    vi.mocked(githubAppAdapter.writePullRequestComment).mockRejectedValueOnce(new Error("GitHub is down"));
    await expect(service.updateForStackDeployment("run-pr-12")).resolves.toBeUndefined();
    expect(githubAppAdapter.writePullRequestComment).toHaveBeenCalledTimes(1);
    expect(console.warn).toHaveBeenCalled();
});

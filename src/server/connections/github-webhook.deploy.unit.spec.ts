import { Prisma } from "@prisma/client";
import * as z from "zod";
import { DeploymentRetryingError } from "@/shared/model/service.exception.model";
import dataAccess from "../adapters/db.client";
import appService from "../apps/app.service";
import previewDeploymentService from "../deployments/preview-deployment.service";
import environmentPreviewService from "../stacks/file/environment-preview.service";
import fileStackService from "../stacks/file/file-stack.service";
import { liveChanges } from "../utils/live-changes.utils";
import service from "./github-webhook.service";

vi.mock("../adapters/db.client", () => ({
    default: {
        client: {
            gitHubWebhookDelivery: {
                create: vi.fn(async () => ({ id: "delivery" })),
                update: vi.fn(),
                updateManyAndReturn: vi.fn(),
            },
            app: { findMany: vi.fn(async () => []) },
            stack: { findMany: vi.fn(async () => []) },
        },
    },
}));
vi.mock("./github-app.service", () => ({
    default: { getByExternalInstallationId: vi.fn(async () => ({ organizationId: "org-a" })) },
}));
vi.mock("./github-installation.service", () => ({ default: {} }));
vi.mock("../utils/live-changes.utils", () => ({ liveChanges: { publish: vi.fn() } }));
// A deploy a person waits on answers as started while it retries, as appService.requestDeploy does.
vi.mock("../apps/app.service", async () => {
    const { startedAnyway } = await import("@/shared/model/service.exception.model");
    const buildAndDeploy = vi.fn();
    return {
        default: {
            buildAndDeploy,
            requestDeploy: async (...args: unknown[]) => Promise.resolve(buildAndDeploy(...args)).catch(startedAnyway),
        },
    };
});
vi.mock("../stacks/file/file-stack.service", () => ({
    default: { onPush: vi.fn(), onPullRequest: vi.fn(async () => undefined) },
}));
vi.mock("../deployments/preview-deployment.service", () => ({ default: { handlePullRequest: vi.fn(async () => 1) } }));
vi.mock("../stacks/file/environment-preview.service", () => ({ default: { handlePullRequest: vi.fn(async () => 2) } }));

const sha = "a".repeat(40);
const push = (ref: string, files: string[] = []) => ({
    ref,
    after: sha,
    repository: { name: "shop", owner: { login: "acme" } },
    installation: { id: 7 },
    commits: [{ added: [], modified: files, removed: [] }],
    head_commit: { id: sha, message: "release v2" },
    pusher: { name: "alex" },
});
const findApps = vi.mocked(dataAccess.client.app.findMany);

describe("GitHub push and pull request webhooks", () => {
    beforeEach(() => vi.clearAllMocks());

    it("deploys only auto-deploy Apps on the branch whose watch paths match", async () => {
        findApps
            .mockResolvedValueOnce([
                { id: "web", watchPaths: ["apps/web/**"] },
                { id: "api", watchPaths: ["apps/api/**"] },
                { id: "all", watchPaths: [] },
            ] as never)
            .mockResolvedValueOnce([{ id: "manual", projectId: "project-1" }] as never);
        const result = await service.handle({
            deliveryId: "push-1",
            event: "push",
            payload: push("refs/heads/main", ["apps/web/page.tsx"]),
        });
        expect(findApps).toHaveBeenCalledWith(
            expect.objectContaining({
                where: expect.objectContaining({
                    autoDeploy: true,
                    deployTrigger: "PUSH",
                    gitBranch: "main",
                    previewSourceAppId: null,
                }),
            }),
        );
        expect(vi.mocked(appService.buildAndDeploy).mock.calls.map(([id]) => id)).toEqual(["web", "all"]);
        // A push may reuse an image another Environment built from the same commit and build inputs.
        expect(vi.mocked(appService.buildAndDeploy).mock.calls.map(([, forceBuild]) => forceBuild)).toEqual([
            false,
            false,
        ]);
        expect(result.deployments).toBe(2);
        // The repository's branch heads moved, so open pages of its Apps read their deploy buttons again.
        expect(liveChanges.publish).toHaveBeenCalledWith({ topic: "app", id: "manual", projectId: "project-1" });
    });

    it("deploys the tagged commit to Apps that follow tags", async () => {
        findApps.mockResolvedValueOnce([{ id: "web" }] as never);
        await service.handle({ deliveryId: "tag-1", event: "push", payload: push("refs/tags/v2.0.0") });
        expect(findApps).toHaveBeenCalledWith(
            expect.objectContaining({ where: expect.objectContaining({ deployTrigger: "TAG" }) }),
        );
        expect(appService.buildAndDeploy).toHaveBeenCalledWith(
            "web",
            false,
            expect.any(String),
            { gitCommitHash: sha, gitCommitMessage: "release v2" },
            { trigger: "push", triggeredBy: "alex" },
        );
    });

    it("gives each App one Deployment ID per delivery, a UUID the API accepts", async () => {
        const apps = [
            { id: "web", watchPaths: [] },
            { id: "api", watchPaths: [] },
        ];
        // Each delivery reads the Apps it deploys, then the repository's Apps whose pages it refreshes.
        for (let delivery = 0; delivery < 3; delivery++)
            findApps.mockResolvedValueOnce(apps as never).mockResolvedValueOnce([] as never);
        await service.handle({ deliveryId: "push-ids", event: "push", payload: push("refs/heads/main") });
        await service.handle({ deliveryId: "push-ids", event: "push", payload: push("refs/heads/main") });
        await service.handle({ deliveryId: "push-other", event: "push", payload: push("refs/heads/main") });

        const ids = vi.mocked(appService.buildAndDeploy).mock.calls.map(([, , id]) => id);
        expect(ids[2]).toBe(ids[0]);
        expect(ids[3]).toBe(ids[1]);
        expect(new Set(ids).size).toBe(4);
        for (const id of ids) expect(z.uuid().parse(id)).toBe(id);
    });

    it("keeps the delivery done when a deploy is left for the worker to try again", async () => {
        findApps.mockResolvedValueOnce([{ id: "web", watchPaths: [] }] as never);
        vi.mocked(appService.buildAndDeploy).mockRejectedValueOnce(
            new DeploymentRetryingError("d-web", new Error("Compute Agent is offline.")),
        );

        await service.handle({ deliveryId: "push-4", event: "push", payload: push("refs/heads/main") });

        expect(dataAccess.client.gitHubWebhookDelivery.update).not.toHaveBeenCalledWith(
            expect.objectContaining({ data: expect.objectContaining({ status: "FAILED" }) }),
        );
    });

    it("deploys every App when one fails, then fails the delivery so a redelivery deploys it", async () => {
        findApps.mockResolvedValueOnce([
            { id: "web", watchPaths: [] },
            { id: "api", watchPaths: [] },
        ] as never);
        vi.mocked(appService.buildAndDeploy).mockRejectedValueOnce(new Error("active Restore"));
        const error = vi.spyOn(console, "error").mockImplementation(() => undefined);
        onTestFinished(() => error.mockRestore());

        await expect(
            service.handle({ deliveryId: "push-3", event: "push", payload: push("refs/heads/main") }),
        ).rejects.toThrow("1 of 2 Apps could not be deployed.");

        expect(vi.mocked(appService.buildAndDeploy).mock.calls.map(([id]) => id)).toEqual(["web", "api"]);
        expect(dataAccess.client.gitHubWebhookDelivery.update).toHaveBeenCalledWith({
            where: { id: "delivery" },
            data: expect.objectContaining({ status: "FAILED" }),
        });
    });

    it("processes a redelivery of a failed or abandoned delivery again, and of any other not at all", async () => {
        const deliveries = dataAccess.client.gitHubWebhookDelivery;
        const taken = () =>
            new Prisma.PrismaClientKnownRequestError("Unique constraint failed", { code: "P2002", clientVersion: "7" });
        vi.mocked(deliveries.create).mockRejectedValue(taken());
        vi.mocked(deliveries.updateManyAndReturn).mockResolvedValueOnce([{ id: "delivery-1" }] as never);
        findApps.mockResolvedValueOnce([{ id: "web", watchPaths: [] }] as never);
        vi.useFakeTimers({ now: new Date("2026-10-09T12:00:00Z") });
        onTestFinished(() => {
            vi.useRealTimers();
            vi.mocked(deliveries.create)
                .mockReset()
                .mockResolvedValue({ id: "delivery" } as never);
        });

        const redelivered = await service.handle({
            deliveryId: "push-4",
            event: "push",
            payload: push("refs/heads/main"),
        });

        expect(redelivered).toEqual({ duplicate: false, deployments: 1 });
        expect(deliveries.updateManyAndReturn).toHaveBeenCalledWith({
            where: {
                deliveryId: "push-4",
                OR: [
                    { status: "FAILED" },
                    { status: "PROCESSING", updatedAt: { lt: new Date("2026-10-09T11:45:00Z") } },
                ],
            },
            data: { status: "PROCESSING", errorMessage: null, processedAt: null },
            select: { id: true },
        });
        expect(deliveries.update).toHaveBeenCalledWith({
            where: { id: "delivery-1" },
            data: expect.objectContaining({ status: "PROCESSED" }),
        });

        vi.mocked(deliveries.updateManyAndReturn).mockResolvedValueOnce([]);
        await expect(
            service.handle({ deliveryId: "push-4", event: "push", payload: push("refs/heads/main") }),
        ).resolves.toEqual({ duplicate: true, deployments: 0 });
        expect(appService.buildAndDeploy).toHaveBeenCalledTimes(1);
    });

    it("hands pull requests to both kinds of previews and posts the plan of each fastploy.yaml the base branch feeds", async () => {
        vi.mocked(dataAccess.client.stack.findMany).mockResolvedValueOnce([
            { id: "stack-1", organizationId: "org-a" },
            { id: "stack-2", organizationId: "org-a" },
        ] as never);
        vi.mocked(fileStackService.onPullRequest).mockRejectedValueOnce(new Error("no Checks permission"));
        const error = vi.spyOn(console, "error").mockImplementation(() => undefined);
        const payload = {
            action: "synchronize",
            number: 3,
            installation: { id: 7 },
            pull_request: {
                head: { sha },
                base: { ref: "main", repo: { name: "shop", owner: { login: "acme" } } },
            },
        };

        const result = await service.handle({ deliveryId: "pr-1", event: "pull_request", payload });

        expect(previewDeploymentService.handlePullRequest).toHaveBeenCalledWith(payload, expect.any(Function));
        expect(environmentPreviewService.handlePullRequest).toHaveBeenCalledWith(payload);
        expect(dataAccess.client.stack.findMany).toHaveBeenCalledWith(
            expect.objectContaining({
                where: expect.objectContaining({
                    configurationMode: "FILE",
                    previewPullRequest: null,
                    gitBranch: "main",
                    githubRepositoryName: "shop",
                }),
            }),
        );
        expect(fileStackService.onPullRequest).toHaveBeenCalledWith("org-a", "stack-1", sha);
        expect(fileStackService.onPullRequest).toHaveBeenCalledWith("org-a", "stack-2", sha);
        expect(error).toHaveBeenCalledWith(
            "[GitHubWebhook] The plan check of Stack stack-1 could not be posted.",
            expect.any(Error),
        );
        expect(result.deployments).toBe(3);
        error.mockRestore();
    });

    it("posts no plan for closed pull requests or payloads it cannot read, and still hands them to previews", async () => {
        const payload = { action: "closed" };
        await service.handle({ deliveryId: "pr-2", event: "pull_request", payload });
        expect(dataAccess.client.stack.findMany).not.toHaveBeenCalled();
        expect(environmentPreviewService.handlePullRequest).toHaveBeenCalledWith(payload);
    });

    it("plans every fastploy.yaml that follows the pushed branch, and keeps going when one fails", async () => {
        findApps.mockResolvedValueOnce([] as never);
        vi.mocked(dataAccess.client.stack.findMany).mockResolvedValueOnce([
            { id: "stack-1", organizationId: "org-a" },
            { id: "stack-2", organizationId: "org-a" },
            { id: "stack-3", organizationId: "org-a" },
        ] as never);
        vi.mocked(fileStackService.onPush)
            .mockResolvedValueOnce({ id: "plan" } as never)
            .mockRejectedValueOnce(new Error("GitHub is down"))
            .mockResolvedValueOnce(undefined);
        const error = vi.spyOn(console, "error").mockImplementation(() => undefined);

        const result = await service.handle({ deliveryId: "push-2", event: "push", payload: push("refs/heads/main") });

        expect(findApps).toHaveBeenCalledWith(
            expect.objectContaining({
                where: expect.objectContaining({
                    stackMemberships: { none: { stack: { configurationMode: "FILE" } } },
                }),
            }),
        );
        expect(dataAccess.client.stack.findMany).toHaveBeenCalledWith(
            expect.objectContaining({
                where: expect.objectContaining({ previewPullRequest: null, gitBranch: "main" }),
            }),
        );
        expect(vi.mocked(fileStackService.onPush).mock.calls).toEqual([
            ["org-a", "stack-1", sha],
            ["org-a", "stack-2", sha],
            ["org-a", "stack-3", sha],
        ]);
        expect(error).toHaveBeenCalledWith(
            "[GitHubWebhook] fastploy.yaml of Stack stack-2 could not be planned.",
            expect.any(Error),
        );
        expect(result.deployments).toBe(1);
        error.mockRestore();
    });

    it("ignores tag pushes without a head commit", async () => {
        const result = await service.handle({
            deliveryId: "tag-empty",
            event: "push",
            payload: { ...push("refs/tags/v2.0.0"), head_commit: null },
        });
        expect(appService.buildAndDeploy).not.toHaveBeenCalled();
        expect(result.deployments).toBe(0);
    });
});

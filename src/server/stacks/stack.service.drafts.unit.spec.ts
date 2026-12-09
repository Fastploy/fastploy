const mocks = vi.hoisted(() => {
    const tx = {
        $executeRaw: vi.fn(),
        stack: { findUnique: vi.fn(), findFirst: vi.fn(), create: vi.fn(), update: vi.fn(), updateMany: vi.fn() },
        stackDraft: { create: vi.fn() },
        stackMember: { findMany: vi.fn() },
        stackDeploymentApp: { findFirst: vi.fn(), findMany: vi.fn() },
        stackDeployment: { create: vi.fn() },
        appDeployment: { update: vi.fn() },
    };
    return {
        tx,
        findEnvironment: vi.fn(),
        findStack: vi.fn(),
        findStackDeployment: vi.fn(),
        analyze: vi.fn(),
        assertRepositorySelection: vi.fn(),
        reserve: vi.fn(),
        reserveRetry: vi.fn(),
        snapshot: vi.fn(),
        validateDeployment: vi.fn(),
        run: vi.fn(),
        publish: vi.fn(),
        transaction: vi.fn(async (operation: (tx: unknown) => Promise<unknown>, _options?: unknown) => operation(tx)),
    };
});
vi.mock("@/server/utils/live-changes.utils", () => ({ liveChanges: { publish: mocks.publish } }));
vi.mock("@/server/adapters/db.client", () => ({
    default: {
        client: {
            environment: { findFirst: mocks.findEnvironment },
            stack: { findFirst: mocks.findStack, updateMany: mocks.tx.stack.updateMany },
            stackDeployment: { findFirst: mocks.findStackDeployment },
            $transaction: mocks.transaction,
        },
    },
}));
vi.mock("@/server/utils/crypto.utils", () => ({
    CryptoUtils: { decrypt: (value: string) => value.replace(/^enc:/, ""), encrypt: (value: string) => `enc:${value}` },
}));
vi.mock("../apps/app.service", () => ({ default: { getExtendedForSnapshot: mocks.snapshot } }));
vi.mock("../deployments/app-deployment.service", () => ({
    default: { reserveInTransaction: mocks.reserve, reserveRetryInTransaction: mocks.reserveRetry },
    RESERVATION_TRANSACTION: { timeout: 60_000 },
}));
vi.mock("../deployments/deployment.service", () => ({ default: { validateDeployment: mocks.validateDeployment } }));
vi.mock("./compose-adapter.service", () => ({ default: { analyze: mocks.analyze } }));
vi.mock("../connections/github-app.service", () => ({
    default: { assertRepositorySelection: mocks.assertRepositorySelection },
}));
vi.mock("@/server/signals/stack-deployment.signal", () => ({ stackDeploymentSignal: { publish: mocks.run } }));

import type { SaveStackDraftInput, StackSpec } from "@/shared/model/stack.model";
import stackService from "./stack.service";

type Internals = {
    materializeMembers: (...args: unknown[]) => Promise<Array<{ appId: string }>>;
    createDeployment: (...args: unknown[]) => Promise<{ id: string }>;
};
const internals = stackService as unknown as Internals;

const github = {
    sourceType: "GITHUB",
    githubAppInstallationId: "install",
    githubRepositoryId: "repo",
    githubRepositoryOwner: "acme",
    githubRepositoryName: "shop",
    gitBranch: "main",
    composePath: "compose.yaml",
    sourceYaml: "services: {}",
    sourceCommitSha: "abc",
} as const;
const inline = { sourceType: "INLINE", sourceYaml: "services: {}" } as const;
const input = (overrides: Partial<SaveStackDraftInput> = {}): SaveStackDraftInput => ({
    projectId: "project",
    environmentId: "environment",
    name: "Shop",
    envFile: "TOKEN=secret",
    source: inline,
    ...overrides,
});
const spec = (services: Array<Record<string, unknown>> = [{ name: "web" }]) =>
    ({ name: "Shop", services, namedVolumes: [] }) as unknown as StackSpec;
const analysis = (overrides: Record<string, unknown> = {}) => ({
    spec: spec(),
    issues: [],
    sourceContentHash: "hash",
    missingVariables: [],
    ...overrides,
});

beforeEach(() => {
    vi.clearAllMocks();
    vi.restoreAllMocks();
    mocks.findStackDeployment.mockReset();
    mocks.analyze.mockReset();
    mocks.findEnvironment.mockResolvedValue({ id: "environment" });
    mocks.analyze.mockResolvedValue(analysis());
    mocks.tx.stack.create.mockImplementation(async ({ data }) => ({ id: data.id ?? "stack-new", ...data }));
    mocks.tx.stack.update.mockImplementation(async ({ where, data }) => ({ id: where.id, ...data }));
    mocks.tx.stack.updateMany.mockResolvedValue({ count: 1 });
    mocks.tx.stackDraft.create.mockResolvedValue({ id: "draft" });
    vi.spyOn(internals, "materializeMembers").mockResolvedValue([{ appId: "app-web" }]);
});

describe("importCompose", () => {
    it("creates an imported Stack with its Apps", async () => {
        mocks.tx.stack.findUnique.mockResolvedValue(null);

        await expect(
            stackService.importCompose("organization", input({ source: github }), "import-1"),
        ).resolves.toEqual({
            stackId: "import-1",
            appIds: ["app-web"],
        });
        expect(mocks.tx.$executeRaw).toHaveBeenCalledOnce();
        expect(mocks.tx.stack.create).toHaveBeenCalledWith({
            data: expect.objectContaining({ id: "import-1", configurationMode: "IMPORTED", autoDeploy: false }),
        });
        expect(mocks.tx.stackDraft.create).toHaveBeenCalledWith({
            data: expect.objectContaining({ status: "READY", sourceCommitSha: "abc" }),
        });
        expect(mocks.publish).toHaveBeenCalledWith({ topic: "stack", id: "import-1", projectId: "project" });
        expect(mocks.publish).toHaveBeenCalledWith({ topic: "organization", id: "organization", kind: "apps" });
    });

    it("returns the earlier result when the same import is repeated", async () => {
        mocks.tx.stack.findUnique.mockResolvedValue({
            id: "import-1",
            organizationId: "organization",
            projectId: "project",
            environmentId: "environment",
            configurationMode: "IMPORTED",
            name: "Shop",
            members: [{ appId: "app-web" }, { appId: "app-db" }],
            drafts: [{ encryptedSourceYaml: "enc:services: {}", encryptedEnvFile: "enc:TOKEN=secret" }],
        });

        await expect(stackService.importCompose("organization", input(), "import-1")).resolves.toEqual({
            stackId: "import-1",
            appIds: ["app-web", "app-db"],
        });
        expect(mocks.tx.stack.create).not.toHaveBeenCalled();
        expect(mocks.tx.stackDraft.create).not.toHaveBeenCalled();
    });

    it.each([
        [{ organizationId: "other" }, "This import belongs to another Environment. Start it again here."],
        [{ projectId: "other" }, "This import belongs to another Environment. Start it again here."],
        [{ environmentId: "other" }, "This import belongs to another Environment. Start it again here."],
        [{ configurationMode: "COMPOSE" }, "This import belongs to another Environment. Start it again here."],
        [{ drafts: [] }, "This import already completed with different settings."],
        [{ name: "Other" }, "This import already completed with different settings."],
        [
            { drafts: [{ encryptedSourceYaml: "enc:other", encryptedEnvFile: "enc:TOKEN=secret" }] },
            "This import already completed with different settings.",
        ],
        [
            { drafts: [{ encryptedSourceYaml: "enc:services: {}", encryptedEnvFile: "enc:" }] },
            "This import already completed with different settings.",
        ],
    ])("refuses to replay an import with %j", async (overrides, message) => {
        mocks.tx.stack.findUnique.mockResolvedValue({
            id: "import-1",
            organizationId: "organization",
            projectId: "project",
            environmentId: "environment",
            configurationMode: "IMPORTED",
            name: "Shop",
            members: [],
            drafts: [{ encryptedSourceYaml: "enc:services: {}", encryptedEnvFile: "enc:TOKEN=secret" }],
            ...overrides,
        });

        await expect(stackService.importCompose("organization", input(), "import-1")).rejects.toThrow(message);
    });

    it.each([
        ["an oversized Compose file", input({ source: { ...inline, sourceYaml: "x".repeat(256_001) } })],
        ["an oversized env file", input({ envFile: "x".repeat(256_001) })],
    ])("rejects %s", async (_, request) => {
        await expect(stackService.importCompose("organization", request, "import-1")).rejects.toThrow(
            "Keep the Compose file and its variables under 256 KB each.",
        );
    });

    it.each([
        ["a Compose file without a plan", analysis({ spec: undefined })],
        ["a Compose file with errors", analysis({ issues: [{ severity: "ERROR" }] })],
    ])("rejects %s", async (_, result) => {
        mocks.analyze.mockResolvedValue(result);

        await expect(stackService.importCompose("organization", input(), "import-1")).rejects.toThrow(
            "Fix the problems in the Compose file, then import.",
        );
    });

    it("requires GitHub for inline services that build images", async () => {
        mocks.analyze.mockResolvedValue(
            analysis({ spec: spec([{ name: "web", build: { context: "." } }]), issues: [{ severity: "WARNING" }] }),
        );

        await expect(stackService.importCompose("organization", input(), "import-1")).rejects.toThrow(
            "Load the file from GitHub to import services that build: their Dockerfiles live in the repository.",
        );
    });
});

describe("retryDeployment", () => {
    const failed = (overrides: Record<string, unknown> = {}, stack: Record<string, unknown> = {}) => ({
        id: "deployment-1",
        stackId: "stack-1",
        releaseId: "release-1",
        status: "ERROR",
        stack: { desiredState: "RUNNING", lifecycleStatus: "ERROR", projectId: "project", ...stack },
        release: { encryptedSpec: `enc:${JSON.stringify(spec([{ name: "web" }]))}` },
        ...overrides,
    });

    beforeEach(() => {
        mocks.tx.stackDeploymentApp.findMany.mockResolvedValue([
            { stackMember: { id: "member-1", appId: "app-web", serviceName: "web" } },
        ]);
        vi.spyOn(internals, "createDeployment").mockResolvedValue({ id: "retry-1" });
    });

    it("retries the services the failed deployment included", async () => {
        mocks.findStackDeployment.mockResolvedValueOnce(failed()).mockResolvedValueOnce(null);

        await expect(stackService.retryDeployment("organization", "deployment-1")).resolves.toEqual({ id: "retry-1" });
        expect(mocks.transaction).toHaveBeenCalledWith(expect.any(Function), { timeout: 60_000 });

        expect(mocks.tx.stack.updateMany).toHaveBeenCalledWith({
            where: { id: "stack-1", desiredState: "RUNNING", lifecycleStatus: "ERROR" },
            data: { lifecycleStatus: "DEPLOYING", desiredState: "RUNNING", lifecycleError: null },
        });
        expect(internals.createDeployment).toHaveBeenCalledWith(
            mocks.tx,
            "stack-1",
            "release-1",
            [{ id: "member-1", appId: "app-web", serviceName: "web" }],
            "RETRY",
            { retryFrom: "deployment-1" },
        );
        expect(mocks.run).toHaveBeenCalledWith({ stackDeploymentId: "retry-1" });
    });

    it.each([
        ["an unknown Deployment", null, "Deployment not found."],
        ["a stopped Stack", failed({}, { desiredState: "STOPPED" }), "Start the Stack before retrying it."],
        ["a Deployment that did not fail", failed({ status: "DEPLOYED" }), "Only failed deployments can be retried."],
        ["a busy Stack", failed({}, { lifecycleStatus: "STOPPING" }), "Wait for the Stack to finish stopping."],
        [
            "a release without a plan",
            failed({ release: { encryptedSpec: "enc:null" } }),
            "This deployment can't be retried. Deploy again instead.",
        ],
    ])("refuses %s", async (_, stored, message) => {
        mocks.findStackDeployment.mockResolvedValueOnce(stored).mockResolvedValueOnce(null);

        await expect(stackService.retryDeployment("organization", "deployment-1")).rejects.toThrow(message);
        expect(mocks.run).not.toHaveBeenCalled();
    });

    it("refuses while another Deployment runs", async () => {
        mocks.findStackDeployment.mockResolvedValueOnce(failed()).mockResolvedValueOnce({ id: "deployment-2" });

        await expect(stackService.retryDeployment("organization", "deployment-1")).rejects.toThrow(
            "A deployment is already running. Wait for it to finish.",
        );
    });

    it.each([
        [
            "another operation claimed the Stack",
            () => mocks.tx.stack.updateMany.mockResolvedValue({ count: 0 }),
            "Another action on these Apps started first. Try again when it finishes.",
        ],
        [
            "a service was removed",
            () => mocks.tx.stackDeploymentApp.findMany.mockResolvedValue([]),
            "An App in this deployment was removed. Deploy again instead.",
        ],
    ])("refuses when %s", async (_, arrange, message) => {
        mocks.findStackDeployment.mockResolvedValueOnce(failed()).mockResolvedValueOnce(null);
        arrange();

        await expect(stackService.retryDeployment("organization", "deployment-1")).rejects.toThrow(message);
        expect(internals.createDeployment).not.toHaveBeenCalled();
    });
});

describe("createDeployment health checks", () => {
    const members = [{ id: "member-1", appId: "app-web", serviceName: "web" }];

    beforeEach(() => {
        mocks.reserve.mockImplementation(async (_tx, _appId, _deploymentId, _flag, _origin, load) => load(mocks.tx));
        mocks.tx.stackDeployment.create.mockResolvedValue({ id: "stack-deployment" });
    });

    it.each([
        ["an HTTP check", { healthChechHttpGetPath: "/health" }],
        ["a TCP check", { healthCheckTcpPort: 3000 }],
        ["a command check", { healthCheckCommand: '["true"]' }],
    ])("accepts a waited-on service with %s", async (_, check) => {
        mocks.snapshot.mockResolvedValue({ id: "app-web", ...check });

        await internals.createDeployment(mocks.tx, "stack-1", "release-1", members, "MANUAL", {
            healthyServices: ["web"],
            sourceCommitSha: "abc",
        });

        expect(mocks.validateDeployment).toHaveBeenCalledWith(expect.objectContaining({ id: "app-web" }));
        expect(mocks.tx.appDeployment.update).toHaveBeenCalledWith({
            where: { id: expect.any(String) },
            data: { gitCommitHash: "abc" },
        });
    });

    it("requires a health check on services others wait for", async () => {
        mocks.snapshot.mockResolvedValue({ id: "app-web" });

        await expect(
            internals.createDeployment(mocks.tx, "stack-1", "release-1", members, "MANUAL", {
                healthyServices: ["web"],
            }),
        ).rejects.toThrow("web needs a Health Check because another service waits for it to be healthy.");
        await expect(internals.createDeployment(mocks.tx, "stack-1", "release-1", members, "MANUAL")).resolves.toEqual({
            id: "stack-deployment",
        });
    });
});

describe("deployRelease", () => {
    const stack = { id: "stack-1", organizationId: "organization", projectId: "project", lifecycleStatus: "RUNNING" };
    const draft = {
        id: "draft-1",
        encryptedSourceYaml: "enc:file",
        encryptedEnvFile: "enc:",
        sourceCommitSha: "sha",
        sourceContentHash: "hash",
    };

    it("marks the Stack failed and rethrows when the release cannot be prepared", async () => {
        await expect(
            stackService.deployRelease(stack, draft, "CLI", async () => {
                throw new Error("prepare failed");
            }),
        ).rejects.toThrow("prepare failed");
        expect(mocks.tx.stack.updateMany).toHaveBeenLastCalledWith({
            where: { id: "stack-1", lifecycleStatus: "RUNNING" },
            data: { lifecycleStatus: "ERROR", lifecycleError: "prepare failed" },
        });
        expect(mocks.run).not.toHaveBeenCalled();
    });

    it("refuses when another operation claimed the Stack first", async () => {
        mocks.tx.stack.updateMany.mockResolvedValueOnce({ count: 0 });
        await expect(
            stackService.deployRelease(stack, draft, "CLI", async () => ({ spec: spec([]), members: [] })),
        ).rejects.toThrow("Another action on these Apps started first. Try again when it finishes.");
    });

    it("gives the reservations of every service as long as one App's, since each waits for its App's lock", async () => {
        mocks.tx.stack.updateMany.mockResolvedValueOnce({ count: 0 });
        await stackService
            .deployRelease(stack, draft, "CLI", async () => ({ spec: spec([]), members: [] }))
            .catch(() => undefined);
        expect(mocks.transaction).toHaveBeenCalledWith(expect.any(Function), { timeout: 60_000 });
    });
});

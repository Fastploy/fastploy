const mocks = vi.hoisted(() => ({
    identity: vi.fn(),
    getStack: vi.fn(),
    setDeployMode: vi.fn(),
    summary: vi.fn(),
    planFromGitHub: vi.fn(),
    deploymentStatus: vi.fn(),
    releaseOf: vi.fn(),
    getPlan: vi.fn(),
    apply: vi.fn(),
    deployments: vi.fn(),
    findRepository: vi.fn(),
}));
/** The tenancy checks find every row a spec names in the requester's Organization. */
const { sameOrganization } = vi.hoisted(() => ({
    sameOrganization: vi.fn(async ({ where }: { where: { id: string } }) => ({
        id: where.id,
        projectId: "p-1",
        environmentId: "env-1",
    })),
}));
vi.mock("@/server/adapters/db.client", () => ({
    default: {
        client: {
            app: { findFirst: sameOrganization },
            project: { findFirst: sameOrganization },
            stack: { findFirst: sameOrganization },
            stackDraft: {
                findFirst: async ({ where }: { where: { id: string } }) => ({
                    id: where.id,
                    stack: { projectId: "p-1", environmentId: "env-1" },
                }),
            },
        },
    },
}));
vi.mock("@/server/utils/requester-identity.utils", () => ({ getIdentityFromApiKeyHeader: mocks.identity }));
vi.mock("@/server/stacks/file/file-stack.service", () => ({
    default: {
        getStack: mocks.getStack,
        setDeployMode: mocks.setDeployMode,
        summary: mocks.summary,
        planFromGitHub: mocks.planFromGitHub,
        deploymentStatus: mocks.deploymentStatus,
        releaseOf: mocks.releaseOf,
        getPlan: mocks.getPlan,
        apply: mocks.apply,
        deployments: mocks.deployments,
    },
}));
vi.mock("@/server/connections/github-app.service", () => ({ default: { findRepository: mocks.findRepository } }));
vi.mock("@/server/platform/param.service", () => ({
    default: { getBoolean: vi.fn() },
    ParamService: { API_OPEN_API_SPEC_ENABLED: "apiOpenApiSpecEnabled" },
}));

import { handleApiV1Request as handle } from "../api-index";
import { withApiKey } from "../api-test.utils";

const handleApiV1Request = (request: Request) => handle(withApiKey(request));

const STACK = "11111111-1111-4111-8111-111111111111";
const SOURCE = "22222222-2222-4222-8222-222222222222";
const RELEASE = "33333333-3333-4333-8333-333333333333";
const PLAN = "44444444-4444-4444-8444-444444444444";
const admin = { organizationId: "org-1", organizationRole: "owner" };
const key = (role: string, environmentIds: string[] = []) => ({
    type: "apiKey",
    session: admin,
    scope: { role, projectIds: [], environmentIds },
});
const stacks: Record<string, object> = {
    [STACK]: { id: STACK, projectId: "project", environmentId: "production" },
    [SOURCE]: { id: SOURCE, projectId: "project", environmentId: "staging" },
};
const request = (method: string, path: string, body?: unknown) =>
    handleApiV1Request(
        new Request(`http://localhost/api/v1${path}`, {
            method,
            headers: { "content-type": "application/json" },
            body: body === undefined ? undefined : JSON.stringify(body),
        }),
    );

describe("Stack routes", () => {
    beforeEach(() => {
        vi.clearAllMocks();
        mocks.identity.mockResolvedValue(key("FULL"));
        mocks.getStack.mockImplementation(async (_organizationId: string, id: string) => stacks[id]);
    });

    it("says whether an Environment can follow a file in a repository, to who may create the Environment", async () => {
        const ask = () => request("GET", "/repository?owner=acme&name=shop");
        mocks.findRepository.mockResolvedValueOnce({ defaultBranch: "main", githubRepositoryId: "42" });
        await expect((await ask()).json()).resolves.toEqual({ defaultBranch: "main" });

        mocks.findRepository.mockResolvedValueOnce(undefined);
        const refused = await ask();
        expect(refused.status).toBe(400);
        expect((await refused.json()).detail).toContain("Fastploy's GitHub App cannot reach acme/shop.");

        mocks.identity.mockResolvedValue(key("DEPLOY"));
        expect((await ask()).status).toBe(403);
    });

    it("turns deploying on push on or off with a full key, and refuses a deploy key", async () => {
        mocks.summary.mockResolvedValue({
            id: STACK,
            projectId: "project",
            environmentId: "production",
            environment: { name: "Production", slug: "production", type: "PRODUCTION" },
            repository: { owner: "acme", name: "shop", branch: "main", path: "fastploy.yaml" },
            autoDeploy: false,
            queuedCommitSha: null,
            previews: false,
            services: [],
            latestDeployment: null,
        });
        const response = await request("POST", `/stacks/${STACK}/settings`, { autoDeploy: false });
        expect(response.status).toBe(200);
        expect(mocks.setDeployMode).toHaveBeenCalledWith("org-1", STACK, false);

        mocks.identity.mockResolvedValue(key("DEPLOY"));
        expect((await request("POST", `/stacks/${STACK}/settings`, { autoDeploy: true })).status).toBe(403);
        expect(mocks.setDeployMode).toHaveBeenCalledTimes(1);
    });

    it("plans one tag for every image service, and an earlier deployment again with its commit and images", async () => {
        mocks.planFromGitHub.mockResolvedValue({ id: PLAN });
        await request("POST", `/stacks/${STACK}/plan`, { imageTag: "v2" });
        expect(mocks.planFromGitHub).toHaveBeenLastCalledWith("org-1", STACK, undefined, {
            images: undefined,
            tag: "v2",
        });

        mocks.deploymentStatus.mockResolvedValue({ stackId: SOURCE });
        mocks.releaseOf.mockResolvedValue({ commitSha: "a".repeat(40), images: { web: "ghcr.io/acme/web@sha256:1" } });
        await request("POST", `/stacks/${STACK}/plan`, { release: { stackDeploymentId: RELEASE } });
        expect(mocks.releaseOf).toHaveBeenCalledWith("org-1", RELEASE, STACK);
        expect(mocks.planFromGitHub).toHaveBeenLastCalledWith("org-1", STACK, "a".repeat(40), {
            images: undefined,
            tag: undefined,
            release: { web: "ghcr.io/acme/web@sha256:1" },
        });
    });

    it("promotes only from an Environment the key may read", async () => {
        mocks.identity.mockResolvedValue(key("DEPLOY", ["production"]));
        mocks.deploymentStatus.mockResolvedValue({ stackId: SOURCE });
        const response = await request("POST", `/stacks/${STACK}/plan`, { release: { stackDeploymentId: RELEASE } });
        expect(response.status).toBe(404);
        expect(mocks.releaseOf).not.toHaveBeenCalled();

        mocks.deploymentStatus.mockRejectedValue(new Error("Stack Deployment not found."));
        mocks.identity.mockResolvedValue(key("FULL"));
        expect(
            (await request("POST", `/stacks/${STACK}/plan`, { release: { stackDeploymentId: RELEASE } })).status,
        ).toBe(404);
    });

    it("applies with the key it was sent and the trigger its reason names", async () => {
        mocks.getPlan.mockResolvedValue({ id: PLAN, stackId: STACK });
        mocks.apply.mockResolvedValue({ stackDeploymentId: "run", waitingForSecrets: false, changed: [] });
        await request("POST", `/plans/${PLAN}/apply`, { idempotencyKey: "ci-7", reason: "rollback" });
        expect(mocks.apply).toHaveBeenLastCalledWith("org-1", PLAN, {
            deleteOrphans: [],
            idempotencyKey: "ci-7",
            trigger: "ROLLBACK",
        });
        await request("POST", `/plans/${PLAN}/apply`, {});
        expect(mocks.apply).toHaveBeenLastCalledWith("org-1", PLAN, {
            deleteOrphans: [],
            idempotencyKey: undefined,
            trigger: "CLI",
        });
    });

    it("deletes services only with a full key and the right to delete Apps, and applies nothing otherwise", async () => {
        mocks.getPlan.mockResolvedValue({ id: PLAN, stackId: STACK });
        mocks.apply.mockResolvedValue({ stackDeploymentId: "run", waitingForSecrets: false, changed: [] });
        const remove = () => request("POST", `/plans/${PLAN}/apply`, { deleteOrphans: ["old", "cache"] });

        mocks.identity.mockResolvedValue(key("DEPLOY"));
        const withDeployKey = await remove();
        expect(withDeployKey.status).toBe(403);
        expect((await withDeployKey.json()).detail).toBe(
            "Deleting old, cache needs an API key with full access. Nothing was applied.",
        );

        const permission = { projectId: "p-1", createApps: true, deleteApps: false, writeApps: true, readApps: true };
        const session = {
            organizationId: "org-1",
            organizationRole: "member",
            userGroup: { roleProjectPermissions: [{ ...permission, roleAppPermissions: [] }] },
        };
        mocks.identity.mockResolvedValue({ ...key("FULL"), session });
        const withoutRight = await remove();
        expect(withoutRight.status).toBe(403);
        expect((await withoutRight.json()).detail).toContain("You may not delete old, cache");
        expect(mocks.apply).not.toHaveBeenCalled();

        mocks.identity.mockResolvedValue(key("FULL"));
        expect((await remove()).status).toBe(200);
        expect(mocks.apply).toHaveBeenCalledWith(
            "org-1",
            PLAN,
            expect.objectContaining({ deleteOrphans: ["old", "cache"] }),
        );
    });

    it("lists deployments by commit, idempotency key and limit", async () => {
        mocks.deployments.mockResolvedValue([]);
        await request("GET", `/stacks/${STACK}/deployments?idempotencyKey=ci-7&limit=50`);
        expect(mocks.deployments).toHaveBeenCalledWith("org-1", STACK, { idempotencyKey: "ci-7", limit: 50 });
        expect((await request("GET", `/stacks/${STACK}/deployments?limit=51`)).status).toBe(422);
    });
});

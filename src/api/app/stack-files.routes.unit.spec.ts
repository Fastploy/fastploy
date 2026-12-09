const mocks = vi.hoisted(() => ({
    resolve: vi.fn(),
    workspace: vi.fn(),
    project: vi.fn(),
    drift: vi.fn(),
    secret: vi.fn(),
    environment: vi.fn(),
    exportFile: vi.fn(),
    override: vi.fn(),
    propose: vi.fn(),
}));
vi.mock("@/api/resolvers", () => ({ resolve: mocks.resolve }));
vi.mock("@/api/authorize", () => ({ authorize: vi.fn(), requireOperator: vi.fn() }));
vi.mock("@/server/apps/app-source-ownership.service", () => ({ default: { override: mocks.override } }));
vi.mock("@/server/projects/environment.service", () => ({ default: { getByIdForOrganization: mocks.environment } }));
vi.mock("@/server/projects/project.service", () => ({ default: { getByIdOrUndefined: mocks.project } }));
vi.mock("@/server/stacks/file/file-proposal.service", () => ({
    default: {
        proposeDriftToFile: mocks.drift,
        exportEnvironmentToRepository: mocks.exportFile,
        proposeFileChanges: mocks.propose,
    },
}));
vi.mock("@/server/stacks/file/file-stack.service", () => ({
    default: { workspace: mocks.workspace, setMissingSecret: mocks.secret },
}));

import { appRoutesUnderTest } from "./app-routes-test.utils";
import { stackFilesRoutes } from "./stack-files.routes";

const STACK = "0f5c1f2e-8f3b-4f0e-9d7a-2b1c3d4e5f60";
const INSTALLATION = "7d2c4b8e-1f3a-4c5d-9e6f-0a1b2c3d4e5f";
const call = appRoutesUnderTest(stackFilesRoutes);
const pullRequest = { kind: "pull-request", url: "https://github.com/acme/shop/pull/7", number: 7 };
const resolveStack = (configurationMode: string) =>
    mocks.resolve.mockResolvedValue({
        rows: { stack: { id: STACK, projectId: "shop", environmentId: "production", configurationMode } },
        subject: {},
    });

beforeEach(() => {
    vi.clearAllMocks();
    resolveStack("FILE");
});

describe("fastploy.yaml Stacks", () => {
    it("sends an imported Compose Stack to its canvas instead of a page", async () => {
        resolveStack("IMPORTED");
        expect((await call("GET", `/stacks/${STACK}`)).body).toEqual({
            kind: "imported",
            projectId: "shop",
            environmentId: "production",
        });
        expect(mocks.workspace).not.toHaveBeenCalled();
    });

    it("writes the Stack's overrides to the file, and sets a secret its plan waits for", async () => {
        mocks.drift.mockResolvedValue(pullRequest);
        expect((await call("POST", `/stacks/${STACK}/file/propose-drift`, {})).body).toEqual(pullRequest);
        expect(mocks.drift).toHaveBeenCalledWith("org-1", STACK, "owner@example.test");

        const secret = { service: "web", name: "STRIPE_KEY", value: "sk_1" };
        expect((await call("POST", `/stacks/${STACK}/secrets`, secret)).status).toBe(200);
        expect(mocks.secret).toHaveBeenCalledWith("org-1", STACK, secret);
    });

    it("exports an Environment of the Project only", async () => {
        mocks.resolve.mockResolvedValue({ rows: { project: { id: "shop" } }, subject: {} });
        mocks.exportFile.mockResolvedValue(pullRequest);
        const body = { environmentId: "production", githubAppInstallationId: INSTALLATION, githubRepositoryId: "42" };
        mocks.environment.mockResolvedValueOnce({ id: "production", projectId: "shop" });
        expect((await call("POST", "/projects/shop/export-to-repository", body)).body).toEqual(pullRequest);
        expect(mocks.exportFile).toHaveBeenCalledWith(
            "org-1",
            "production",
            { githubAppInstallationId: INSTALLATION, githubRepositoryId: "42" },
            "owner@example.test",
        );
        mocks.environment.mockResolvedValueOnce({ id: "staging", projectId: "other" });
        expect((await call("POST", "/projects/shop/export-to-repository", body)).status).toBe(404);
    });

    it("overrides fields the file sets for an App, and proposes writing them back", async () => {
        mocks.resolve.mockResolvedValue({ rows: { app: { id: "web" } }, subject: {} });
        expect((await call("POST", "/apps/web/file/override", { fields: ["replicas"] })).status).toBe(200);
        expect(mocks.override).toHaveBeenCalledWith("web", ["replicas"]);
        expect((await call("POST", "/apps/web/file/override", { fields: [] })).status).toBe(422);

        mocks.propose.mockResolvedValue(pullRequest);
        const input = { fields: ["replicas"], mode: "write" };
        expect((await call("POST", "/apps/web/file/propose", input)).body).toEqual(pullRequest);
        expect(mocks.propose).toHaveBeenCalledWith("org-1", "web", input, "owner@example.test");
    });
});

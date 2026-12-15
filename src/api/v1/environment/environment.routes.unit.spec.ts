const mocks = vi.hoisted(() => ({
    identity: vi.fn(),
    create: vi.fn(),
    getByIdForOrganization: vi.fn(),
    linkEnvironment: vi.fn(),
    getAllForProject: vi.fn(),
    getSharedVariableNames: vi.fn(),
    setSharedValues: vi.fn(),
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
        },
    },
}));
vi.mock("@/server/utils/requester-identity.utils", () => ({ getIdentityFromApiKeyHeader: mocks.identity }));
vi.mock("@/server/projects/environment.service", () => ({
    default: {
        create: mocks.create,
        getByIdForOrganization: mocks.getByIdForOrganization,
        getAllForProject: mocks.getAllForProject,
        getSharedVariableNames: mocks.getSharedVariableNames,
        setSharedValues: mocks.setSharedValues,
    },
}));
vi.mock("@/server/connections/zeeli-vault-installation.service", () => ({
    default: { linkEnvironment: mocks.linkEnvironment },
}));
vi.mock("@/server/platform/param.service", () => ({
    default: { getBoolean: vi.fn() },
    ParamService: { API_OPEN_API_SPEC_ENABLED: "apiOpenApiSpecEnabled" },
}));

import { handleApiV1Request as handle } from "../api-index";
import { withApiKey } from "../api-test.utils";

const handleApiV1Request = (request: Request) => handle(withApiKey(request));

const admin = { organizationId: "org-1", organizationRole: "owner" };
const create = (body: unknown) =>
    handleApiV1Request(
        new Request("http://localhost/api/v1/environments", {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify(body),
        }),
    );
const input = { projectId: "p-1", name: "Staging", type: "STAGING", computeId: crypto.randomUUID() };

describe("POST /environments", () => {
    beforeEach(() => vi.clearAllMocks());

    it("creates an Environment for an admin", async () => {
        mocks.identity.mockResolvedValue({ type: "apiKey", session: admin });
        mocks.create.mockResolvedValue({
            id: "env-staging",
            organizationId: "org-1",
            projectId: "p-1",
            computeId: input.computeId,
            name: "Staging",
            slug: "staging",
            type: "STAGING",
            protected: false,
            deployedAt: null,
            createdAt: new Date(0),
            updatedAt: new Date(0),
        });

        const response = await create(input);

        expect(response.status).toBe(200);
        expect((await response.json()).id).toBe("env-staging");
        expect(mocks.create).toHaveBeenCalledWith("org-1", "p-1", {
            name: "Staging",
            type: "STAGING",
            computeId: input.computeId,
        });
    });

    it("refuses deploy keys and members", async () => {
        mocks.identity.mockResolvedValue({
            type: "apiKey",
            session: admin,
            scope: { role: "DEPLOY", projectIds: [], environmentIds: [] },
        });
        expect((await create(input)).status).toBe(403);
        mocks.identity.mockResolvedValue({ type: "apiKey", session: { ...admin, organizationRole: "member" } });
        expect((await create(input)).status).toBe(403);
        expect(mocks.create).not.toHaveBeenCalled();
    });
});

describe("GET /environments", () => {
    it("leaves out Environments being deleted, so a name finds the live one", async () => {
        mocks.identity.mockResolvedValue({ type: "apiKey", session: admin });
        const environment = (id: string, deletionRequestedAt: Date | null) => ({
            id,
            organizationId: "org-1",
            projectId: "p-1",
            computeId: "compute-1",
            name: "Staging",
            slug: "staging",
            type: "STAGING",
            protected: false,
            deployedAt: null,
            deletionRequestedAt,
            createdAt: new Date(0),
            updatedAt: new Date(0),
            compute: { id: "compute-1" },
        });
        mocks.getAllForProject.mockResolvedValue([environment("env-old", new Date(0)), environment("env-new", null)]);

        const response = await handleApiV1Request(new Request("http://localhost/api/v1/environments?projectId=p-1"));

        expect(response.status).toBe(200);
        expect((await response.json()).map(({ id }: { id: string }) => id)).toEqual(["env-new"]);
    });
});

describe("POST /environments/:environmentId/zeeli-vault", () => {
    const environment = { id: "env-1", projectId: "p-1", organizationId: "org-1" };
    const link = (body: unknown) =>
        handleApiV1Request(
            new Request("http://localhost/api/v1/environments/env-1/zeeli-vault", {
                method: "POST",
                headers: { "content-type": "application/json" },
                body: JSON.stringify(body),
            }),
        );

    beforeEach(() => vi.clearAllMocks());

    it("links the Environment for an org admin with a FULL-scope key", async () => {
        mocks.identity.mockResolvedValue({
            type: "apiKey",
            session: admin,
            scope: { role: "FULL", projectIds: [], environmentIds: [] },
        });
        mocks.getByIdForOrganization.mockResolvedValue(environment);
        mocks.linkEnvironment.mockResolvedValue({ vaultProjectName: "P", vaultEnvironmentName: "E" });

        const response = await link({ vaultProjectId: "vproj" });

        expect(response.status).toBe(200);
        expect(await response.json()).toEqual({ vaultProjectName: "P", vaultEnvironmentName: "E" });
        expect(mocks.linkEnvironment).toHaveBeenCalledWith(admin, "env-1", { vaultProjectId: "vproj" });
    });

    it("refuses members and keys scoped below FULL", async () => {
        mocks.getByIdForOrganization.mockResolvedValue(environment);
        mocks.identity.mockResolvedValue({ type: "apiKey", session: { ...admin, organizationRole: "member" } });
        expect((await link({})).status).toBe(403);
        mocks.identity.mockResolvedValue({
            type: "apiKey",
            session: admin,
            scope: { role: "DEPLOY", projectIds: [], environmentIds: [] },
        });
        expect((await link({})).status).toBe(403);
        expect(mocks.linkEnvironment).not.toHaveBeenCalled();
    });

    it("answers not found for another Organization's Environment", async () => {
        mocks.identity.mockResolvedValue({ type: "apiKey", session: admin });
        mocks.getByIdForOrganization.mockResolvedValue(null);
        expect((await link({})).status).toBe(404);
        expect(mocks.linkEnvironment).not.toHaveBeenCalled();
    });
});

describe("/environments/:environmentId/variables with a key limited to Environments", () => {
    const production = { id: "env-prod", projectId: "p-1", organizationId: "org-1" };
    const keyFor = (environmentIds: string[]) => ({
        type: "apiKey",
        session: admin,
        scope: { role: "DEPLOY", projectIds: [], environmentIds },
    });
    const variables = (method: "GET" | "POST") =>
        handleApiV1Request(
            new Request("http://localhost/api/v1/environments/env-prod/variables", {
                method,
                headers: { "content-type": "application/json" },
                body: method === "POST" ? JSON.stringify({ variables: { DATABASE_URL: "x" } }) : undefined,
            }),
        );

    beforeEach(() => {
        vi.clearAllMocks();
        mocks.getByIdForOrganization.mockResolvedValue(production);
        mocks.getSharedVariableNames.mockResolvedValue(["DATABASE_URL"]);
        mocks.setSharedValues.mockResolvedValue(["DATABASE_URL"]);
    });

    it("refuses to read or write another Environment's shared variables", async () => {
        mocks.identity.mockResolvedValue(keyFor(["env-staging"]));
        expect((await variables("GET")).status).toBe(404);
        expect((await variables("POST")).status).toBe(404);
        expect(mocks.getSharedVariableNames).not.toHaveBeenCalled();
        expect(mocks.setSharedValues).not.toHaveBeenCalled();
    });

    it("reads and writes the Environment the key reaches", async () => {
        mocks.identity.mockResolvedValue(keyFor(["env-prod"]));
        expect((await variables("GET")).status).toBe(200);
        expect((await variables("POST")).status).toBe(200);
        expect(mocks.setSharedValues).toHaveBeenCalledWith("org-1", "env-prod", { DATABASE_URL: "x" });
    });
});

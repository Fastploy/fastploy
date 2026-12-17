const mocks = vi.hoisted(() => ({
    resolve: vi.fn(),
    ensureWriteApp: vi.fn(),
    save: vi.fn(),
    savePort: vi.fn(),
    requestDeploy: vi.fn(),
    apps: vi.fn(),
    inspect: vi.fn(),
    hostname: vi.fn(),
    fromTemplate: vi.fn(),
    backUpNewApps: vi.fn(),
    lastBackups: vi.fn(),
    deploy: vi.fn(),
    pending: vi.fn(),
    listStaged: vi.fn(),
    discardStaged: vi.fn(),
    environments: vi.fn(),
    computes: vi.fn(),
    installations: vi.fn(),
    stacks: vi.fn(),
    connections: vi.fn(),
    vaultLink: vi.fn(),
    projects: vi.fn(),
    cardFacts: vi.fn(),
    deleteProject: vi.fn(),
}));
vi.mock("@/api/resolvers", () => ({ resolve: mocks.resolve }));
vi.mock("@/api/authorize", () => ({ authorize: vi.fn(), requireOperator: vi.fn() }));
vi.mock("@/server/utils/shared-authorization.utils", () => ({ ensureWriteApp: mocks.ensureWriteApp }));
vi.mock("@/server/apps/app.service", () => ({
    default: {
        save: mocks.save,
        savePort: mocks.savePort,
        requestDeploy: mocks.requestDeploy,
        getAllAppsByProjectID: mocks.apps,
    },
}));
vi.mock("@/server/apps/staged-changes.service", () => ({
    default: { list: mocks.listStaged, discard: mocks.discardStaged },
}));
vi.mock("@/server/deployments/deployment-origin.utils", () => ({
    originOf: async (_identity: unknown, trigger: string) => ({ trigger, triggeredBy: "Ada" }),
}));
vi.mock("@/server/deployments/image-pull.service", () => ({ default: { inspect: mocks.inspect } }));
vi.mock("@/server/projects/project.service", () => ({
    default: { getAll: mocks.projects, getCardFacts: mocks.cardFacts, deleteById: mocks.deleteProject },
}));
vi.mock("@/server/apps/app-deletion.service", () => ({ default: {} }));
vi.mock("@/server/apps/app-template.service", () => ({ default: { createAppFromTemplate: mocks.fromTemplate } }));
vi.mock("@/server/backups/backup-policy.service", () => ({
    default: { backUpNewApps: mocks.backUpNewApps, getLastBackups: mocks.lastBackups },
}));
vi.mock("@/shared/templates/all.templates", () => ({
    allTemplates: [{ name: "Blog", templates: [{ appModel: { name: "Postgres" } }, { appModel: { name: "Ghost" } }] }],
    templateOptions: [],
}));
vi.mock("@/server/apps/template-stats.service", () => ({
    default: { withStats: async <T>(options: T) => options },
}));
vi.mock("@/server/connections/github-app.service", () => ({ default: { getInstallations: mocks.installations } }));
vi.mock("@/server/deployments/project-deployment.service", () => ({
    default: { deploy: mocks.deploy, getPending: mocks.pending },
}));
vi.mock("@/server/domains/app-domain.service", () => ({ default: { assignGeneratedDomain: mocks.hostname } }));
vi.mock("@/server/projects/environment.service", () => ({ default: { getAllForProject: mocks.environments } }));
vi.mock("@/server/compute/compute.service", () => ({ default: { getAllForOrganization: mocks.computes } }));
vi.mock("@/server/connections/zeeli-vault-link.service", () => ({ default: { getView: mocks.vaultLink } }));
vi.mock("@/server/stacks/stack.service", () => ({
    default: { getAllForProject: mocks.stacks },
}));
vi.mock("@/server/projects/project-connections.service", () => ({
    default: { forEnvironments: mocks.connections },
}));

import { createTestApp } from "@/__tests__/app-test.utils";
import {
    DeploymentFailedException,
    ForbiddenException,
    ServiceException,
} from "@/shared/model/service.exception.model";
import { UserGroupUtils } from "@/shared/utils/role.utils";
import { appRoutesUnderTest } from "./app-routes-test.utils";
import { projectsRoutes } from "./projects.routes";

const PROJECT = "project-1";
const call = appRoutesUnderTest(projectsRoutes);
const environment = (id: string, type: string) => ({
    id,
    name: id === "production" ? "Production" : "Staging",
    type,
    slug: id,
    protected: false,
    deployedAt: null,
    organizationId: "org-1",
    projectId: PROJECT,
    computeId: "compute-1",
    createdAt: new Date(0),
    updatedAt: new Date(0),
    compute: { id: "compute-1", name: "EU", status: "READY" },
});
const app = (id: string, environmentId: string, patch: object = {}) =>
    createTestApp({ id, name: id, projectId: PROJECT, environmentId, ...patch });

beforeEach(() => {
    vi.clearAllMocks();
    vi.restoreAllMocks();
    mocks.resolve.mockResolvedValue({
        rows: {
            project: { id: PROJECT, name: "Shop", deletionRequestedAt: null },
            app: { id: "app-1", projectId: PROJECT, environmentId: "env-1" },
        },
        subject: {},
    });
    mocks.environments.mockResolvedValue([environment("staging", "STAGING"), environment("production", "PRODUCTION")]);
    mocks.computes.mockResolvedValue([{ id: "compute-1", name: "EU" }]);
    mocks.installations.mockResolvedValue([]);
    mocks.stacks.mockResolvedValue([]);
    mocks.connections.mockResolvedValue(new Map());
    mocks.pending.mockResolvedValue([]);
    mocks.lastBackups.mockResolvedValue([]);
    mocks.hostname.mockResolvedValue(undefined);
});

describe("the Project canvas", () => {
    beforeEach(() => {
        vi.spyOn(UserGroupUtils, "sessionHasReadAccessForApp").mockImplementation((_s, appId) => appId !== "worker");
        vi.spyOn(UserGroupUtils, "sessionHasWriteAccessForApp").mockReturnValue(true);
        vi.spyOn(UserGroupUtils, "isAdmin").mockReturnValue(false);
    });

    it("opens Production with the Apps the person may read, their edges, and each Compute's name only", async () => {
        mocks.apps.mockResolvedValue([
            app("api", "production", { appType: "APP" }),
            app("db", "production", { appType: "POSTGRES" }),
            app("worker", "production"),
            app("preview", "staging"),
        ]);
        const backup = {
            appId: "db",
            volumeId: null,
            kind: "DATABASE_LOGICAL",
            schedule: "0 3 * * *",
            retentionMode: "COUNT",
            retentionCount: 7,
            retentionDays: null,
            keepHourly: null,
            keepDaily: null,
            keepWeekly: null,
            keepMonthly: null,
            keepYearly: null,
            lastBackupAt: new Date("2026-12-07T03:00:00Z"),
        };
        mocks.lastBackups.mockResolvedValue([backup]);
        mocks.connections.mockResolvedValue(
            new Map([
                [
                    "production",
                    [
                        { source: "api", target: "db", variables: ["DATABASE_URL"] },
                        { source: "db", target: "api", variables: [] },
                        { source: "worker", target: "db", variables: ["DATABASE_URL"] },
                        { source: "api", target: "worker", variables: ["WORKER_URL"] },
                    ],
                ],
            ]),
        );
        const { status, body } = await call("GET", `/projects/${PROJECT}/canvas`);
        expect(status).toBe(200);
        const canvas = body as Record<string, unknown> & { apps: { id: string }[] };
        expect(canvas.environmentId).toBe("production");
        expect(canvas.apps.map(({ id }) => id)).toEqual(["api", "db"]);
        expect(canvas.connections).toEqual([
            { source: "api", target: "db" },
            { source: "db", target: "api" },
        ]);
        expect(canvas.computes).toEqual([{ id: "compute-1", name: "EU" }]);
        expect(canvas.environments).toMatchObject([{ appCount: 1 }, { appCount: 3 }]);
        expect(canvas.zeeliVaultLink).toBeNull();
        expect(JSON.stringify(body)).not.toContain("secret");
        expect(mocks.pending).toHaveBeenCalledWith("org-1", "production", ["api", "db"]);
        expect(mocks.connections).toHaveBeenCalledWith("org-1", ["production"]);
        expect(mocks.vaultLink).not.toHaveBeenCalled();
        // Only databases are asked about, and their schedules come back with when each last backed up.
        expect(mocks.lastBackups).toHaveBeenCalledWith("org-1", ["db"]);
        expect(canvas.backups).toEqual([{ ...backup, lastBackupAt: "2026-12-07T03:00:00.000Z" }]);
    });

    it("opens the Environment asked for, with its Zeeli Vault link for those who manage Environments", async () => {
        vi.mocked(UserGroupUtils.isAdmin).mockReturnValue(true);
        mocks.apps.mockResolvedValue([app("preview", "staging")]);
        mocks.vaultLink.mockResolvedValue(null);
        const { body } = await call("GET", `/projects/${PROJECT}/canvas?environmentId=staging`);
        expect(body).toMatchObject({ environmentId: "staging", apps: [{ id: "preview" }] });
        expect(mocks.vaultLink).toHaveBeenCalledWith("org-1", "staging");
    });

    it("sends health check header values and usernames only for Apps the person can change", async () => {
        const secrets = {
            healthCheckHttpHeadersJson: JSON.stringify([{ name: "Authorization", value: "Bearer probe-token" }]),
            gitUsername: "deploy-bot",
        };
        mocks.apps.mockResolvedValue([app("api", "production", secrets), app("web", "production", secrets)]);
        vi.mocked(UserGroupUtils.sessionHasWriteAccessForApp).mockImplementation((_s, appId) => appId === "web");
        const { body } = await call("GET", `/projects/${PROJECT}/canvas`);
        const [api, web] = (body as { apps: Record<string, string>[] }).apps;
        expect(api).toMatchObject({
            gitUsername: "",
            healthCheckHttpHeadersJson: '[{"name":"Authorization","value":""}]',
        });
        expect(web).toMatchObject(secrets);
    });

    it("says a Project being deleted, and one without Environments, has no Environment to open", async () => {
        mocks.resolve.mockResolvedValue({
            rows: { project: { id: PROJECT, name: "Shop", deletionRequestedAt: new Date(0) } },
            subject: {},
        });
        mocks.apps.mockResolvedValue([]);
        mocks.environments.mockResolvedValue([]);
        const { body } = await call("GET", `/projects/${PROJECT}/canvas`);
        expect(body).toMatchObject({ project: { deletionRequested: true }, environmentId: null, apps: [] });
        expect(mocks.stacks).not.toHaveBeenCalled();
    });
});

describe("adding Apps", () => {
    const connectionId = "5f0e8a4e-7c1d-4b1e-9b8a-2f6d3c4e5a6b";
    const image = (source: object) =>
        call("POST", `/projects/${PROJECT}/apps/quick-source`, {
            environmentId: "env-1",
            source: { kind: "image", containerImageSource: "ghcr.io/acme/web:1", ...source },
        });
    beforeEach(() => {
        mocks.environments.mockResolvedValue([{ id: "env-1" }]);
        mocks.save.mockResolvedValue({ id: "app-1", name: "web", deployHookIdHash: "deploy-secret" });
    });

    it("creates an empty App and answers only its ID, in an Environment of the Project", async () => {
        const { status, body } = await call("POST", `/projects/${PROJECT}/apps`, {
            name: "API",
            environmentId: "env-1",
        });
        expect(status).toBe(200);
        expect(body).toEqual({ id: "app-1" });
        expect(mocks.save).toHaveBeenCalledWith({ name: "API", projectId: PROJECT, environmentId: "env-1" });
        expect((await call("POST", `/projects/${PROJECT}/apps`, { name: "API", environmentId: "other" })).status).toBe(
            400,
        );
    });

    it("creates an image App on the port the page showed, pulled with the chosen connection", async () => {
        const { body } = await image({ containerRegistryConnectionId: connectionId, port: 8080 });
        expect(body).toEqual({ appId: "app-1", message: "web added" });
        expect(mocks.inspect).not.toHaveBeenCalled();
        expect(mocks.save).toHaveBeenCalledWith(
            expect.objectContaining({ sourceType: "CONTAINER", containerRegistryConnectionId: connectionId }),
            false,
        );
        expect(mocks.savePort).toHaveBeenCalledWith({ appId: "app-1", port: 8080 });
        expect(mocks.hostname).toHaveBeenCalledWith("org-1", "app-1");
    });

    it("starts the first deploy for Deploy now, and keeps the App when it cannot start", async () => {
        expect((await image({ port: 80, deploy: true })).body).toMatchObject({ message: "web added and deploying" });
        expect(mocks.requestDeploy).toHaveBeenCalledWith("app-1", false, undefined, undefined, {
            trigger: "deploy",
            triggeredBy: "Ada",
        });
        mocks.requestDeploy.mockRejectedValueOnce(new DeploymentFailedException("There is no Dockerfile on main."));
        expect((await image({ port: 80, deploy: true })).body).toMatchObject({
            message: "web added, but its deploy didn't start: There is no Dockerfile on main.",
        });
        mocks.requestDeploy.mockRejectedValueOnce(new ServiceException("Compute is offline."));
        expect((await image({ port: 80, deploy: true })).body).toMatchObject({
            message: "web added, but its deploy didn't start: Compute is offline.",
        });
        const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
        mocks.requestDeploy.mockRejectedValueOnce(new Error("socket hang up"));
        expect((await image({ port: 80, deploy: true })).body).toMatchObject({
            message: "web added, but its deploy didn't start: Deploy it from its Deployments.",
        });
        expect(warn).toHaveBeenCalledWith(expect.stringContaining("app-1 didn't start"), expect.any(Error));
        warn.mockRestore();
    });

    it("listens where the image says when the page gave no port, and gives one that exposes none no port or address", async () => {
        mocks.inspect.mockResolvedValueOnce({ ports: [3000, 9090] }).mockResolvedValueOnce({ ports: [] });
        await image({});
        expect(mocks.inspect).toHaveBeenCalledWith("org-1", "ghcr.io/acme/web:1", null);
        expect(mocks.savePort).toHaveBeenLastCalledWith({ appId: "app-1", port: 3000 });
        expect(mocks.hostname).toHaveBeenCalledTimes(1);
        mocks.savePort.mockClear();
        mocks.hostname.mockClear();
        await image({});
        expect(mocks.savePort).not.toHaveBeenCalled();
        expect(mocks.hostname).not.toHaveBeenCalled();
    });

    it("adds a template's Apps, backs them up, gives the last an address, deploys them, and survives that failing", async () => {
        mocks.fromTemplate.mockResolvedValue(["db-1", "web-1"]);
        mocks.backUpNewApps.mockResolvedValue(undefined);
        const add = (deploy = true) =>
            call("POST", `/projects/${PROJECT}/apps/from-template`, {
                environmentId: "env-1",
                templateName: "Blog",
                deploy,
            });
        expect((await add(false)).body).toEqual({ appIds: ["db-1", "web-1"], message: "Postgres and Ghost added" });
        expect(mocks.requestDeploy).not.toHaveBeenCalled();
        expect((await add()).body).toEqual({
            appIds: ["db-1", "web-1"],
            message: "Postgres and Ghost added and deploying",
        });
        expect(mocks.backUpNewApps).toHaveBeenCalledWith("org-1", ["db-1", "web-1"]);
        expect(mocks.hostname).toHaveBeenCalledWith("org-1", "web-1");
        const origin = { trigger: "deploy", triggeredBy: "Ada" };
        expect(mocks.requestDeploy.mock.calls).toEqual([
            ["db-1", false, undefined, undefined, origin],
            ["web-1", false, undefined, undefined, origin],
        ]);
        // One App's deploy that cannot start leaves the others deploying, and the message names it.
        mocks.requestDeploy.mockClear();
        mocks.requestDeploy.mockRejectedValueOnce(new ServiceException("Compute is offline."));
        expect((await add()).body).toMatchObject({
            message: "Postgres and Ghost added, but the deploy of Postgres didn't start: Compute is offline.",
        });
        expect(mocks.requestDeploy.mock.calls.map(([appId]) => appId)).toEqual(["db-1", "web-1"]);
        const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
        mocks.hostname.mockRejectedValue(new Error("no domain"));
        expect((await add()).status).toBe(200);
        expect(warn).toHaveBeenCalledWith(expect.stringContaining("No public address"), expect.any(Error));
    });
});

describe("staged changes", () => {
    it("deploys only once every App named is one the person may change", async () => {
        mocks.deploy.mockResolvedValue([{ appId: "a", name: "a", deploymentId: "d-1" }]);
        const deploy = () =>
            call("POST", `/projects/${PROJECT}/changes/deploy`, { environmentId: "env-1", appIds: ["a", "b"] });
        expect((await deploy()).body).toEqual([{ appId: "a", name: "a", deploymentId: "d-1" }]);
        expect(mocks.ensureWriteApp).toHaveBeenCalledTimes(2);
        expect(mocks.deploy).toHaveBeenCalledWith("org-1", PROJECT, "env-1", ["a", "b"], {
            trigger: "deploy",
            triggeredBy: "Ada",
        });
        mocks.deploy.mockClear();
        mocks.ensureWriteApp.mockRejectedValueOnce(new ForbiddenException("You don't have access to this."));
        expect((await deploy()).status).toBe(403);
        expect(mocks.deploy).not.toHaveBeenCalled();
    });

    it("lists the changes of Apps the person may change, and discards one of them", async () => {
        mocks.listStaged.mockResolvedValue({ a: [] });
        const listed = await call("GET", `/projects/${PROJECT}/changes?environmentId=env-1&appIds=a`);
        expect(listed.body).toEqual({ a: [] });
        expect(mocks.listStaged).toHaveBeenCalledWith("org-1", "env-1", ["a"]);
        mocks.discardStaged.mockResolvedValue([]);
        const discarded = await call("POST", "/apps/app-1/changes/discard", { keys: ["replicas"] });
        expect(discarded.body).toEqual([]);
        expect(mocks.discardStaged).toHaveBeenCalledWith("org-1", "app-1", ["replicas"]);
    });
});

describe("the Projects list", () => {
    it("lists readable Projects with only the Apps the person may read, and how far a deletion has come", async () => {
        vi.spyOn(UserGroupUtils, "sessionHasReadAccessToProject").mockImplementation((_s, id) => id === PROJECT);
        vi.spyOn(UserGroupUtils, "sessionHasReadAccessForApp").mockImplementation((_s, id) => id !== "worker");
        const base = { organizationId: "org-1", createdAt: new Date(0), updatedAt: new Date(0), environments: [] };
        mocks.projects.mockResolvedValue([
            {
                ...base,
                id: PROJECT,
                name: "Shop",
                deletionRequestedAt: null,
                apps: [
                    { id: "api", name: "api", environmentId: "production", deletionStatus: null },
                    { id: "db", name: "db", environmentId: "production", deletionStatus: null },
                    { id: "worker", name: "worker", environmentId: "production", deletionStatus: null },
                    { id: "api-stg", name: "api", environmentId: "staging", deletionStatus: null },
                ],
                environments: [
                    environment("staging", "STAGING"),
                    { ...environment("production", "PRODUCTION"), deployedAt: new Date(0) },
                ],
            },
            { ...base, id: "other", name: "Other", deletionRequestedAt: null, apps: [] },
        ]);
        const facts = (appType = "APP") => ({
            appType,
            iconSource: null,
            public: appType === "APP",
            lastDeployment: { id: "d1", triggeredBy: "Ada" },
        });
        mocks.cardFacts.mockResolvedValue(
            new Map([
                ["api", facts()],
                ["db", facts("POSTGRES")],
                ["api-stg", facts()],
            ]),
        );
        mocks.connections.mockResolvedValue(
            new Map([
                [
                    "production",
                    [
                        { source: "api", target: "db", variables: ["DATABASE_URL"] },
                        { source: "worker", target: "db", variables: ["DATABASE_URL"] },
                    ],
                ],
            ]),
        );
        mocks.computes.mockResolvedValue([{ id: "compute-1", name: "EU" }]);
        const { body } = await call("GET", "/projects");
        expect(mocks.cardFacts).toHaveBeenCalledWith("org-1", ["api", "db", "api-stg"]);
        // Only the Environment each canvas opens on has its connections read.
        expect(mocks.connections).toHaveBeenCalledWith("org-1", ["production"]);
        expect(body).toMatchObject({
            // Whether it holds data counts every App, not only the ones this person reads.
            projects: [
                {
                    id: PROJECT,
                    apps: [
                        {
                            id: "api",
                            environmentId: "production",
                            appType: "APP",
                            public: true,
                            lastDeployment: { id: "d1", triggeredBy: "Ada" },
                        },
                        { id: "db", appType: "POSTGRES", public: false },
                        { id: "api-stg", environmentId: "staging" },
                    ],
                    // The canvas opens on Production, and connects only the Apps there.
                    canvasPreview: { environmentId: "production", connections: [{ source: "api", target: "db" }] },
                    deletion: null,
                    holdsData: true,
                },
            ],
            computes: [{ id: "compute-1", name: "EU" }],
        });
        const { projects } = body as { projects: { apps: object[] }[] };
        expect(projects).toHaveLength(1);
        // Their values stay on the server.
        expect(projects.flatMap(({ apps }) => apps).some((app) => "variables" in app)).toBe(false);
    });

    it("deletes a Project by its name, without the last Backups when asked", async () => {
        const { status } = await call("DELETE", `/projects/${PROJECT}?confirmationName=Shop&withoutLastBackup=true`);
        expect(status).toBe(200);
        expect(mocks.deleteProject).toHaveBeenCalledWith("org-1", PROJECT, "Shop", true);
    });
});

const mocks = vi.hoisted(() => ({
    projects: vi.fn(),
    apps: vi.fn(),
    appDomains: vi.fn(),
    deployments: vi.fn(),
    domains: vi.fn(),
    stacks: vi.fn(),
}));
vi.mock("../adapters/db.client", () => ({
    default: {
        client: {
            appDomain: { findMany: mocks.appDomains },
            appDeployment: { findMany: mocks.deployments },
            domain: { findMany: mocks.domains },
            stack: { findMany: mocks.stacks },
        },
    },
}));
vi.mock("./project.service", () => ({ default: { getAll: mocks.projects } }));
vi.mock("../apps/app.service", () => ({ default: { getAllForOrganization: mocks.apps } }));

import type { UserSession } from "@/shared/model/sim-session.model";
import paletteService from "./palette.service";

const admin = { userId: "u", organizationId: "org-1", organizationRole: "admin" } as unknown as UserSession;
const member = {
    userId: "u",
    organizationId: "org-1",
    organizationRole: "member",
    userGroup: {
        name: "Developers",
        roleProjectPermissions: [
            {
                projectId: "shop",
                readApps: true,
                writeApps: false,
                roleAppPermissions: [],
                project: { apps: [{ id: "app-web" }] },
            },
        ],
    },
} as unknown as UserSession;

beforeEach(() => {
    vi.clearAllMocks();
    mocks.projects.mockResolvedValue([
        { id: "shop", name: "Shop" },
        { id: "blog", name: "Blog" },
    ]);
    mocks.apps.mockResolvedValue([
        {
            id: "app-web",
            name: "web",
            projectId: "shop",
            environmentId: "shop-production",
            environment: { name: "Production" },
            sourceType: "GIT",
            gitUrl: "https://git.example/web",
            gitBranch: "main",
            deletionStatus: null,
        },
        {
            id: "app-cms",
            name: "cms",
            projectId: "blog",
            environmentId: "blog-production",
            environment: { name: "Production" },
            sourceType: "CONTAINER",
            containerImageSource: null,
            deletionStatus: "RUNNING",
        },
    ]);
    mocks.appDomains.mockResolvedValue([{ hostname: "web.example.com", appId: "app-web" }]);
    mocks.deployments.mockResolvedValue([
        { id: "d-7", gitCommitHash: "abc1234", gitCommitMessage: "Fix", appId: "app-web" },
    ]);
    mocks.domains.mockResolvedValue([{ id: "d-1", name: "example.com" }]);
    mocks.stacks.mockResolvedValue([
        {
            id: "stack-shop",
            name: "shop",
            projectId: "shop",
            environmentId: "shop-production",
            environment: { name: "Production" },
            configurationMode: "FILE",
            sourcePath: "fastploy.yaml",
        },
        {
            id: "stack-legacy",
            name: "legacy",
            projectId: "shop",
            environmentId: "shop-production",
            environment: { name: "Production" },
            configurationMode: "IMPORTED",
            sourcePath: null,
        },
    ]);
});

describe("the command palette's search", () => {
    it("lists without a search only the Projects and Apps the person may open, with what keeps an App from deploying", async () => {
        const found = await paletteService.search(member);
        expect(found.projects).toEqual([{ id: "shop", name: "Shop" }]);
        expect(found.apps).toEqual([
            {
                id: "app-web",
                name: "web",
                projectId: "shop",
                projectName: "Shop",
                environmentId: "shop-production",
                environmentName: "Production",
                sourceType: "GIT",
                sourceConfigured: true,
                deleting: false,
            },
        ]);
        expect([found.appDomains, found.commits, found.domains]).toEqual([[], [], []]);
        expect(mocks.appDomains).not.toHaveBeenCalled();

        const cms = (await paletteService.search(admin)).apps.find(({ id }) => id === "app-cms");
        expect(cms).toMatchObject({ sourceConfigured: false, deleting: true });
    });

    it("lists without a search the Stacks of the Projects the person may read, leaving out those being deleted", async () => {
        const found = await paletteService.search(member);
        expect(mocks.stacks).toHaveBeenCalledWith(
            expect.objectContaining({
                where: { organizationId: "org-1", projectId: { in: ["shop"] }, lifecycleStatus: { not: "DELETING" } },
            }),
        );
        const place = {
            projectId: "shop",
            projectName: "Shop",
            environmentId: "shop-production",
            environmentName: "Production",
        };
        expect(found.stacks).toEqual([
            { id: "stack-shop", name: "shop", ...place, imported: false, path: "fastploy.yaml" },
            { id: "stack-legacy", name: "legacy", ...place, imported: true, path: null },
        ]);
        expect((await paletteService.search(member, "shop")).stacks).toEqual([]);
        expect(mocks.stacks).toHaveBeenCalledTimes(1);
    });

    it("searches only the App domains and commits of those Apps, once per App domain and App, and sends no Projects or Apps again", async () => {
        const found = await paletteService.search(member, "abc1");
        expect([found.projects, found.apps, found.stacks]).toEqual([[], [], []]);
        expect(mocks.appDomains).toHaveBeenCalledWith(
            expect.objectContaining({
                where: expect.objectContaining({ appId: { in: ["app-web"] } }),
                distinct: ["hostname", "appId"],
            }),
        );
        const web = { appId: "app-web", appName: "web", projectId: "shop", environmentId: "shop-production" };
        expect(found.appDomains).toEqual([{ hostname: "web.example.com", ...web }]);
        expect(found.commits).toEqual([{ sha: "abc1234", message: "Fix", deploymentId: "d-7", ...web }]);
        // Each commit opens its newest Deployment.
        expect(mocks.deployments).toHaveBeenCalledWith(
            expect.objectContaining({
                distinct: ["appId", "gitCommitHash"],
                orderBy: [{ appId: "asc" }, { gitCommitHash: "asc" }, { sequence: "desc" }],
            }),
        );
        // Domains are an admin's.
        expect(found.domains).toEqual([]);
        expect(mocks.domains).not.toHaveBeenCalled();
    });

    it("reads a commit only from a hexadecimal search of four characters or more", async () => {
        await paletteService.search(admin, "fix");
        expect(mocks.deployments).not.toHaveBeenCalled();
        expect((await paletteService.search(admin, "web")).domains).toEqual([{ id: "d-1", name: "example.com" }]);
    });
});

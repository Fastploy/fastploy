import { UserGroupUtils } from "@/shared/utils/role.utils";

const mocks = vi.hoisted(() => ({
    projects: vi.fn(),
    deployments: vi.fn(),
    usage: vi.fn(),
    computes: vi.fn(),
    serverInfo: vi.fn(),
    serverUsage: vi.fn(),
    shortestRoom: vi.fn(),
}));
vi.mock("@/server/projects/project.service", () => ({ default: { getAll: mocks.projects } }));
vi.mock("@/server/deployments/app-deployment.service", () => ({
    default: { getRecentForOrganization: mocks.deployments },
}));
vi.mock("@/server/apps/monitoring.service", () => ({ default: { getMonitoringForAllApps: mocks.usage } }));
vi.mock("@/server/compute/compute.service", () => ({ default: { getAllForOrganization: mocks.computes } }));
vi.mock("@/server/compute/compute-server.service", () => ({
    default: { getServerInfo: mocks.serverInfo, getServerResourceUsage: mocks.serverUsage },
}));
vi.mock("@/server/runtime/placement.service", () => ({ default: { shortestRoom: mocks.shortestRoom } }));

import type { UserSession } from "@/shared/model/sim-session.model";
import overviewService from "./overview.service";

const session = (organizationRole: string) => ({ organizationId: "org-1", organizationRole }) as UserSession;

const deployment = (appId: string, extra: object = {}) => ({
    id: `deployment-${appId}`,
    appId,
    status: "APPLIED",
    forceBuild: false,
    buildJobName: null,
    gitCommitHash: "0123456789abcdef",
    image: null,
    imageDigest: null,
    gitCommitMessage: "Commit",
    errorMessage: null,
    createdAt: new Date(0),
    app: {
        name: appId,
        projectId: "project-1",
        environmentId: "env-1",
        project: { id: "project-1", name: "Shop" },
        environment: { name: "Production" },
    },
    ...extra,
});

const usage = (appId: string) => ({
    appId,
    appName: appId,
    projectId: "project-1",
    projectName: "Shop",
    environmentId: "env-1",
    measured: true,
    cpuUsagePercent: 1,
    ramUsageBytes: 1,
});

beforeEach(() => {
    vi.spyOn(UserGroupUtils, "sessionHasReadAccessToProject").mockReturnValue(true);
    vi.spyOn(UserGroupUtils, "sessionHasReadAccessForApp").mockImplementation((_session, appId) => appId === "api");
    mocks.projects.mockResolvedValue([
        {
            id: "project-1",
            name: "Shop",
            environments: [{ id: "env-1", name: "Production", computeId: "compute-1" }],
            apps: [
                { id: "api", name: "API", environmentId: "env-1", appType: "APP", iconSource: null },
                {
                    id: "billing",
                    name: "Billing",
                    environmentId: "env-1",
                    appType: "POSTGRES",
                    iconSource: "postgres:18",
                },
            ],
        },
    ]);
    mocks.deployments.mockResolvedValue([
        deployment("api"),
        deployment("billing"),
        deployment("api", { id: "image", image: "nginx:1.27-alpine", gitCommitHash: null }),
    ]);
    mocks.usage.mockResolvedValue([usage("api"), usage("billing")]);
});

it("sends a member only the Apps, Deployments and usage they may read", async () => {
    vi.spyOn(UserGroupUtils, "isAdmin").mockReturnValue(false);

    const { data } = await overviewService.read(session("member"));

    expect(data.projects).toEqual([
        {
            id: "project-1",
            name: "Shop",
            apps: [
                {
                    id: "api",
                    name: "API",
                    environmentId: "env-1",
                    environmentName: "Production",
                    appType: "APP",
                    iconSource: null,
                },
            ],
        },
    ]);
    expect(
        data.deployments.map(({ id, source, projectId, environmentId }) => [id, source, projectId, environmentId]),
    ).toEqual([
        ["deployment-api", "0123456", "project-1", "env-1"],
        ["image", "1.27-alpine", "project-1", "env-1"],
    ]);
    expect(
        (data.busiestApps ?? []).map(({ appId, projectId, environmentId }) => [appId, projectId, environmentId]),
    ).toEqual([["api", "project-1", "env-1"]]);
    expect(mocks.computes).not.toHaveBeenCalled();
});

it("leaves out of Busiest Apps one the live sample has no figures for yet, rather than show it idle", async () => {
    mocks.usage.mockResolvedValue([
        { ...usage("api"), measured: false, cpuUsagePercent: 0, ramUsageBytes: 0 },
        usage("billing"),
    ]);
    vi.spyOn(UserGroupUtils, "isAdmin").mockReturnValue(false);
    vi.spyOn(UserGroupUtils, "sessionHasReadAccessForApp").mockReturnValue(true);

    const { data } = await overviewService.read(session("member"));

    expect((data.busiestApps ?? []).map(({ appId }) => appId)).toEqual(["billing"]);
});

it("shows each Compute's stored status, which follows its Servers' sessions and heartbeats, whatever its usage query got", async () => {
    vi.spyOn(UserGroupUtils, "isAdmin").mockReturnValue(true);
    mocks.computes.mockResolvedValue([
        { status: "READY", id: "compute-1", name: "Primary" },
        { status: "UNREACHABLE", id: "compute-2", name: "Edge" },
    ]);
    mocks.serverInfo.mockResolvedValue([]);
    mocks.serverUsage.mockImplementation(async (id: string) => {
        if (id === "compute-1") throw new Error("Compute Agent is offline.");
        return [];
    });

    const { data } = await overviewService.read(session("admin"));

    expect(data.computes.map(({ name, status }) => [name, status])).toEqual([
        ["Primary", "READY"],
        ["Edge", "UNREACHABLE"],
    ]);
});

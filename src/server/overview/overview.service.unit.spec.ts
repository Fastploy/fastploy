import { UserGroupUtils } from "@/shared/utils/role.utils";

const mocks = vi.hoisted(() => ({
    projects: vi.fn(),
    deployments: vi.fn(),
    alerts: vi.fn(),
    usage: vi.fn(),
    computes: vi.fn(),
    serverInfo: vi.fn(),
    serverUsage: vi.fn(),
}));
vi.mock("@/server/projects/project.service", () => ({ default: { getAll: mocks.projects } }));
vi.mock("@/server/deployments/app-deployment.service", () => ({
    default: { getRecentForOrganization: mocks.deployments },
}));
vi.mock("@/server/alerts/alert.service", () => ({ default: { getVisible: mocks.alerts } }));
vi.mock("@/server/apps/monitoring.service", () => ({ default: { getMonitoringForAllApps: mocks.usage } }));
vi.mock("@/server/compute/compute.service", () => ({ default: { getAllForOrganization: mocks.computes } }));
vi.mock("@/server/compute/compute-server.service", () => ({
    default: { getServerInfo: mocks.serverInfo, getServerResourceUsage: mocks.serverUsage },
}));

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

beforeEach(() => {
    vi.spyOn(UserGroupUtils, "sessionHasReadAccessToProject").mockReturnValue(true);
    vi.spyOn(UserGroupUtils, "sessionHasReadAccessForApp").mockImplementation((_session, appId) => appId === "api");
    mocks.projects.mockResolvedValue([
        {
            id: "project-1",
            name: "Shop",
            environments: [{ id: "env-1", name: "Production", computeId: "compute-1" }],
            apps: [
                { id: "api", name: "API", environmentId: "env-1" },
                { id: "billing", name: "Billing", environmentId: "env-1" },
            ],
        },
    ]);
    mocks.deployments.mockResolvedValue([
        deployment("api"),
        deployment("billing"),
        deployment("api", { id: "image", image: "nginx:1.27-alpine", gitCommitHash: null }),
    ]);
    const usage = (appId: string) => ({
        appId,
        appName: appId,
        projectId: "project-1",
        projectName: "Shop",
        environmentId: "env-1",
        cpuUsagePercent: 1,
        ramUsageBytes: 1,
    });
    mocks.usage.mockResolvedValue([usage("api"), usage("billing")]);
});

it("sends a member only the Apps, Deployments and usage they may read, and the Alerts they see", async () => {
    vi.spyOn(UserGroupUtils, "isAdmin").mockReturnValue(false);
    mocks.alerts.mockResolvedValue([]);

    const { data, computeOptions } = await overviewService.read(session("member"));

    expect(data.projects).toEqual([
        {
            id: "project-1",
            name: "Shop",
            apps: [{ id: "api", name: "API", environmentId: "env-1", environmentName: "Production" }],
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
    expect(data.alerts).toEqual([]);
    expect(computeOptions).toEqual([]);
    expect(mocks.alerts).toHaveBeenCalledWith(session("member"));
    expect(mocks.computes).not.toHaveBeenCalled();
});

it("shows an admin the open Alerts only", async () => {
    vi.spyOn(UserGroupUtils, "isAdmin").mockReturnValue(true);
    const alert = {
        id: "a",
        kind: "SERVER_OFFLINE",
        subjectName: "s",
        path: "/compute",
        detail: "d",
        openedAt: new Date(),
    };
    mocks.alerts.mockResolvedValue([alert, { ...alert, id: "resolved", resolvedAt: new Date() }]);
    mocks.computes.mockResolvedValue([]);

    const { data } = await overviewService.read(session("admin"));

    expect(data.alerts.map(({ id }) => id)).toEqual(["a"]);
});

it("shows each Compute's stored status, which follows its Servers' sessions and heartbeats, whatever its usage query got", async () => {
    vi.spyOn(UserGroupUtils, "isAdmin").mockReturnValue(true);
    mocks.alerts.mockResolvedValue([]);
    const compute = { publicIpv4: null };
    mocks.computes.mockResolvedValue([
        { ...compute, status: "READY", id: "compute-1", name: "Primary" },
        { ...compute, status: "UNREACHABLE", id: "compute-2", name: "Edge" },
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

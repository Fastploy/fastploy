import type { AppLiveStatusModel } from "@/shared/model/app-live-status.model";
import {
    cardCellLayout,
    failedWords,
    lastActivity,
    liveAppOf,
    matchesSearch,
    type ProjectApp,
    projectApps,
    projectCounts,
    projectsSummary,
} from "./projects.utils";

const project = {
    id: "shop",
    apps: [
        {
            id: "web",
            environmentId: "prod",
            appType: "APP",
            iconSource: "node.svg",
            public: true,
            lastDeployment: null,
        },
        {
            id: "api",
            environmentId: "prod",
            appType: "POSTGRES",
            iconSource: null,
            public: false,
            lastDeployment: { id: "d2", triggeredBy: "Priya Natarajan" },
        },
    ],
    environments: [
        { id: "prod", name: "Production" },
        { id: "stg", name: "staging" },
    ],
} as Parameters<typeof projectApps>[0];

const live = (appId: string, environmentId: string, more: Partial<AppLiveStatusModel> = {}) =>
    ({
        appId,
        appName: appId,
        projectId: "shop",
        projectName: "Shop",
        environmentId,
        deploymentStatus: "DEPLOYED",
        hasDeployment: true,
        ...more,
    }) as AppLiveStatusModel;

const projectAppsOf = (statuses: AppLiveStatusModel[]) => projectApps(project, statuses.map(liveAppOf));

const app = (name: string, more: Partial<ProjectApp> = {}): ProjectApp => ({
    id: name,
    name,
    environmentId: "prod",
    environmentName: "Production",
    cell: "running",
    deployFailed: false,
    appType: "APP",
    iconSource: null,
    public: false,
    ...more,
});

it("checks the Apps the list read until their live statuses load, with no name to show or match yet", () => {
    const apps = projectApps(project, undefined);
    expect(apps.map(({ id, name, cell }) => [id, name, cell])).toEqual([
        ["web", "", "checking"],
        ["api", "", "checking"],
    ]);
    expect(matchesSearch("Shop", apps, "app")).toBe(false);
});

it("takes a Project's Apps from their live statuses, in the Project's order of Environments", () => {
    const apps = projectAppsOf([
        live("web-stg", "stg"),
        live("other", "prod", { projectId: "blog" }),
        live("api", "prod", { deploymentStatus: "ERROR", errorMessage: "Build failed\nat line 3", readyReplicas: 1 }),
        live("new", "prod", { hasDeployment: false, deploymentStartedAt: "2026-01-01T00:00:00Z" }),
    ]);
    expect(apps.map(({ id, environmentName }) => [id, environmentName])).toEqual([
        ["api", "Production"],
        ["new", "Production"],
        ["web-stg", "staging"],
    ]);
    expect(apps[0]).toMatchObject({ cell: "attn", failure: "Build failed", deployFailed: true });
    // A request that never ran has no deploy to tell of.
    expect(apps[1].deployStartedAt).toBeUndefined();
});

it("draws each App with what the list read of it, and names who deployed only the Deployment live counts", () => {
    const checking = projectApps(project, undefined);
    expect(checking.map(({ appType, environmentId }) => [appType, environmentId])).toEqual([
        ["APP", "prod"],
        ["POSTGRES", "prod"],
    ]);
    const [api, web, unlisted] = projectAppsOf([
        live("api", "prod", { deploymentId: "d2" }),
        live("web", "prod", { deploymentId: "d1" }),
        live("new", "prod", { deploymentId: "d3" }),
    ]);
    expect(api).toMatchObject({ appType: "POSTGRES", public: false, deployedBy: "Priya Natarajan" });
    // Its newest Deployment is not the one the list read: nobody rather than the wrong person.
    expect(web).toMatchObject({ iconSource: "node.svg", public: true, deployedBy: undefined });
    expect(unlisted).toMatchObject({ appType: "APP", iconSource: null, public: false, deployedBy: undefined });
    const stale = projectAppsOf([live("api", "prod", { deploymentId: "d9" })]);
    expect(stale[0].deployedBy).toBeUndefined();
});

it("names what happened last: an App deploying, else the newest deploy", () => {
    const older = app("api", { deployStartedAt: "2026-01-01T00:00:00Z" });
    const newer = app("web", { deployStartedAt: "2026-01-02T00:00:00Z" });
    expect(lastActivity([older, newer])).toEqual({ app: newer, deploying: false });
    expect(lastActivity([older, app("worker", { cell: "deploying" })])?.deploying).toBe(true);
    expect(lastActivity([app("none")])).toBeUndefined();
});

it("matches a search by the Project's name or any App's", () => {
    expect(matchesSearch("Shop", [app("checkout")], " CHECK ")).toBe(true);
    expect(matchesSearch("Shop", [app("checkout")], "sho")).toBe(true);
    expect(matchesSearch("Shop", [app("checkout")], "blog")).toBe(false);
    expect(matchesSearch("Shop", [], "")).toBe(true);
});

it("says a deploy failed only where the live status proves it", () => {
    const [stillServing, failedDeploy, crashed] = projectAppsOf([
        live("web", "prod", { deploymentStatus: "ERROR", readyReplicas: 1 }),
        live("api", "prod", { deploymentStatus: "ERROR", errorMessage: "Build failed" }),
        // Every Replica crashed after a good deploy: the App failed, its deploy did not.
        live("worker", "prod", { deploymentStatus: "ERROR", readyReplicas: 0 }),
    ]);
    expect([stillServing, failedDeploy, crashed].map(({ cell, deployFailed }) => [cell, deployFailed])).toEqual([
        ["attn", true],
        ["failed", true],
        ["failed", false],
    ]);
    expect(failedWords(failedDeploy)).toBe("api · Last deploy failed");
    expect(failedWords(crashed)).toBe("worker · Failed");
});

it("counts the Projects, their Apps and the failed ones in the line under the title", () => {
    const failedDeploy = app("api", { cell: "failed", deployFailed: true });
    const crashed = app("worker", { cell: "failed" });
    expect(projectsSummary(0, [])).toEqual({ counts: "No Projects yet", failed: [] });
    expect(projectsSummary(3, [app("web"), failedDeploy, app("site", { cell: "attn", deployFailed: true })])).toEqual({
        counts: "3 Projects · 3 Apps",
        failed: ["2 failed Deployments"],
    });
    expect(projectsSummary(2, [failedDeploy, crashed]).failed).toEqual(["1 failed Deployment", "1 failed App"]);
    expect(projectsSummary(1, [app("web")])).toEqual({ counts: "1 Project · 1 App", failed: [] });
    expect(projectCounts(1, 3)).toBe("1 App · 3 Environments");
});

it("fits eight cells on a card and seven on a narrow one, the last counting the rest", () => {
    expect(cardCellLayout(8)).toEqual({ rendered: 8, phoneFrom: 6, wideMore: 0, phoneMore: 2 });
    expect(cardCellLayout(7)).toEqual({ rendered: 7, phoneFrom: 7, wideMore: 0, phoneMore: 0 });
    expect(cardCellLayout(10)).toEqual({ rendered: 7, phoneFrom: 6, wideMore: 3, phoneMore: 4 });
});

import type { AppLiveStatusModel } from "@/shared/model/app-live-status.model";
import {
    cardCellLayout,
    lastActivity,
    matchesSearch,
    type ProjectApp,
    projectApps,
    projectCounts,
    projectsSummary,
} from "./projects.utils";

const project = {
    id: "shop",
    apps: [{ id: "web" }, { id: "api" }],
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

const app = (name: string, more: Partial<ProjectApp> = {}): ProjectApp => ({
    id: name,
    name,
    environmentId: "prod",
    environmentName: "Production",
    cell: "running",
    ...more,
});

it("checks the Apps the list read until their live statuses load", () => {
    expect(projectApps(project, undefined).map(({ id, cell }) => [id, cell])).toEqual([
        ["web", "checking"],
        ["api", "checking"],
    ]);
});

it("takes a Project's Apps from their live statuses, in the Project's order of Environments", () => {
    const apps = projectApps(project, [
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
    expect(apps[0]).toMatchObject({ cell: "attn", failure: "Build failed" });
    // A request that never ran has no deploy to tell of.
    expect(apps[1].deployStartedAt).toBeUndefined();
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

it("counts the Projects, their Apps and the failed deploys in the line under the title", () => {
    expect(projectsSummary(0, 0, 0)).toEqual({ counts: "No Projects yet", failed: undefined });
    expect(projectsSummary(3, 13, 1)).toEqual({ counts: "3 Projects · 13 Apps", failed: "1 failed Deployment" });
    expect(projectsSummary(1, 1, 0)).toEqual({ counts: "1 Project · 1 App", failed: undefined });
    expect(projectCounts(1, 3)).toBe("1 App · 3 Environments");
});

it("fits eight cells on a card and seven on a narrow one, the last counting the rest", () => {
    expect(cardCellLayout(8)).toEqual({ rendered: 8, phoneFrom: 6, wideMore: 0, phoneMore: 2 });
    expect(cardCellLayout(7)).toEqual({ rendered: 7, phoneFrom: 7, wideMore: 0, phoneMore: 0 });
    expect(cardCellLayout(10)).toEqual({ rendered: 7, phoneFrom: 6, wideMore: 3, phoneMore: 4 });
});

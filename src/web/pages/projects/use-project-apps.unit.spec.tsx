import { act, renderHook } from "@testing-library/react";
import type { ProjectSummary } from "@/shared/contracts/app/projects";
import type { AppLiveStatusModel } from "@/shared/model/app-live-status.model";
import { useAppStatus } from "@/web/lib/states/zustand.states";
import { useProjectApps } from "./use-project-apps";

const projects = [
    { id: "shop", apps: [{ id: "web" }], environments: [{ id: "prod", name: "Production" }] },
    { id: "blog", apps: [{ id: "site" }], environments: [{ id: "prod-b", name: "Production" }] },
] as ProjectSummary[];

const live = (appId: string, projectId: string, environmentId: string, more: Partial<AppLiveStatusModel> = {}) =>
    ({
        appId,
        appName: appId,
        projectId,
        projectName: projectId,
        environmentId,
        deploymentStatus: "DEPLOYED",
        hasDeployment: true,
        readyReplicas: 1,
        ...more,
    }) as AppLiveStatusModel;

beforeEach(() => useAppStatus.setState({ appStatus: new Map(), isLoading: true }));

it("checks each Project's Apps until the live statuses load, then draws them by Project", () => {
    const { result } = renderHook(() => useProjectApps(projects));
    expect(result.current.get("shop")?.map(({ cell }) => cell)).toEqual(["checking"]);
    act(() => useAppStatus.getState().setAppStatus([live("web", "shop", "prod"), live("site", "blog", "prod-b")]));
    expect(result.current.get("shop")?.map(({ id, cell }) => [id, cell])).toEqual([["web", "running"]]);
    expect(result.current.get("blog")?.map(({ id }) => id)).toEqual(["site"]);
});

it("works the Apps out again only when a status changes what a card draws", () => {
    act(() => useAppStatus.getState().setAppStatus([live("web", "shop", "prod")]));
    let renders = 0;
    const { result } = renderHook(() => {
        renders += 1;
        return useProjectApps(projects);
    });
    const first = result.current;
    // A Replica moving between Servers changes nothing a card shows.
    act(() => useAppStatus.getState().updateAppStatus(live("web", "shop", "prod", { notReadyReason: "pulling" })));
    expect(renders).toBe(1);
    expect(result.current).toBe(first);
    act(() => useAppStatus.getState().updateAppStatus(live("web", "shop", "prod", { deploymentStatus: "DEPLOYING" })));
    expect(result.current).not.toBe(first);
    expect(result.current.get("shop")?.[0].cell).toBe("deploying");
});

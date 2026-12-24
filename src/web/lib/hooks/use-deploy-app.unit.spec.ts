// @vitest-environment jsdom

import { act, renderHook } from "@testing-library/react";
import { createTestApi } from "@/__tests__/api-test-client";
import { createTestRouter } from "@/__tests__/router-test.utils";
import { ApiProblem } from "@/shared/api/problem";
import { appContracts } from "@/shared/contracts/app";
import type { AppLiveStatusModel } from "@/shared/model/app-live-status.model";
import { useAppStatus, useDeploymentActivity } from "@/web/lib/states/zustand.states";
import { useDeployApp } from "./use-deploy-app";

const app = {
    id: "a1",
    name: "api",
    projectId: "p1",
    projectName: "Shop",
    environmentId: "env-1",
    sourceType: "GITHUB",
};

beforeEach(() => {
    vi.resetAllMocks();
    useAppStatus.setState({ appStatus: new Map(), isLoading: false });
    useDeploymentActivity.setState({ activities: [] });
});

it("starts the App's clock at this deploy, not the one before it", async () => {
    const earlier = "2026-09-19T12:00:00.000Z";
    useAppStatus.getState().updateAppStatus({
        appId: app.id,
        projectId: app.projectId,
        deploymentStatus: "DEPLOYED",
        deploymentStartedAt: earlier,
    } as AppLiveStatusModel);
    const api = createTestApi();
    const routing = createTestRouter();
    api.answer(appContracts.deployApp, { deploymentId: "d-1" });
    const { result } = renderHook(() => useDeployApp(), {
        wrapper: ({ children }) => routing.wrapper({ children: api.wrapper({ children }) }),
    });

    await act(() => result.current(app, false, { bulk: true }));

    const status = useAppStatus.getState().appStatus.get(app.id);
    expect(status?.deploymentStatus).toBe("PENDING");
    expect(status?.deploymentStartedAt).not.toBe(earlier);
    expect(Date.parse(status?.deploymentStartedAt ?? "")).toBeGreaterThan(Date.parse(earlier));
});

it("puts the App back as it was when the Compute refuses the deploy", async () => {
    const api = createTestApi();
    const routing = createTestRouter();
    api.answer(appContracts.deployApp, new ApiProblem(503, { detail: "Compute is offline." }));
    const { result } = renderHook(() => useDeployApp(), {
        wrapper: ({ children }) => routing.wrapper({ children: api.wrapper({ children }) }),
    });

    await act(() => result.current(app, false, { bulk: true }));

    expect(useAppStatus.getState().appStatus.get(app.id)?.deploymentStatus).toBe("SHUTDOWN");
});

it("shows a Git App's deploy as queued, never building, while the Compute has not said whether it builds", async () => {
    const api = createTestApi();
    const routing = createTestRouter();
    let seen: string | undefined;
    let activity: string | undefined;
    api.answer(appContracts.deployApp, () => {
        seen = useAppStatus.getState().appStatus.get(app.id)?.deploymentStatus;
        activity = useDeploymentActivity.getState().activities[0]?.status;
        return { deploymentId: "d-1" };
    });
    const { result } = renderHook(() => useDeployApp(), {
        wrapper: ({ children }) => routing.wrapper({ children: api.wrapper({ children }) }),
    });

    await act(() => result.current(app, false, { bulk: true }));

    expect(seen).toBe("PENDING");
    expect(activity).toBe("PENDING");
});

it("opens the new deploy's log, but stays where edits are unsaved, which the move would drop", async () => {
    const api = createTestApi();
    const routing = createTestRouter();
    routing.navigate.mockResolvedValue(undefined);
    api.answer(appContracts.deployApp, { deploymentId: "d-1" });
    const { result } = renderHook(() => useDeployApp(), {
        wrapper: ({ children }) => routing.wrapper({ children: api.wrapper({ children }) }),
    });
    const edited = document.createElement("div");
    edited.setAttribute("data-unsaved-changes", "");
    document.body.append(edited);

    await expect(act(() => result.current(app))).resolves.toBe(true);
    expect(routing.navigate).not.toHaveBeenCalled();

    edited.remove();
    await act(() => result.current(app));
    expect(routing.navigate).toHaveBeenCalledExactlyOnceWith({
        href: expect.stringMatching(/^\/p1\/env-1\/a1\/deployments\?logs=[\w-]+$/),
    });
});

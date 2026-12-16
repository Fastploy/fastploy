import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import type { AppLiveStatusModel } from "@/shared/model/app-live-status.model";
import { describeStatus } from "@/shared/status/registry";
import { TooltipProvider } from "@/web/components/ui/tooltip";
import { useAppStatus } from "@/web/lib/states/zustand.states";
import AppStatusIndicator from "./app-status-indicator";

afterEach(cleanup);
beforeEach(() => useAppStatus.setState({ appStatus: new Map(), isLoading: false }));

const live = (patch: Partial<AppLiveStatusModel>): AppLiveStatusModel => ({
    appId: "app-1",
    appName: "Web",
    projectId: "p",
    projectName: "P",
    environmentId: "env-1",
    deploymentStatus: "DEPLOYED",
    hasDeployment: true,
    ...patch,
});
const show = () =>
    render(
        <TooltipProvider delayDuration={0}>
            <AppStatusIndicator appId="app-1" showLabel />
        </TooltipProvider>,
    );

it("says a running App with fewer Replicas ready is Running, how many are ready, and the runtime's reason after", async () => {
    useAppStatus.getState().setAppStatus([
        live({
            replicas: 3,
            readyReplicas: 2,
            notReadyReason: "Deployment does not have minimum availability.",
        }),
    ]);
    show();
    const label = screen.getByText("Running · 2 of 3 Replicas ready");
    expect(label.previousElementSibling?.className).toContain("bg-warning");

    fireEvent.focus(label.parentElement as HTMLElement);
    const tooltip = await screen.findByRole("tooltip");
    expect(tooltip.textContent).toBe(
        "2 of 3 Replicas ready. The App runs on the ready ones.\nDeployment does not have minimum availability.",
    );
});

it("says plain Running once every Replica is ready, and clears the reason", () => {
    useAppStatus.getState().setAppStatus([live({ replicas: 3, readyReplicas: 2, notReadyReason: "not yet" })]);
    show();
    act(() => useAppStatus.getState().updateAppStatus(live({ readyReplicas: 3, notReadyReason: null })));
    expect(screen.getByText("Running").previousElementSibling?.className).toContain("bg-success");
    expect(useAppStatus.getState().appStatus.get("app-1")?.notReadyReason).toBeNull();
});

it("says Not deployed for an App never deployed, and Stopped only for one that ran", () => {
    useAppStatus.getState().setAppStatus([live({ deploymentStatus: "SHUTDOWN", hasDeployment: false })]);
    show();
    expect(screen.getByText("Not deployed")).toBeTruthy();
    expect(screen.queryByText("Stopped")).toBeNull();

    act(() => useAppStatus.getState().updateAppStatus(live({ deploymentStatus: "SHUTDOWN", replicas: 0 })));
    expect(screen.getByText("Stopped")).toBeTruthy();
});

it("says Unknown for an App whose Server was lost, with what to do in the tooltip, never Failed", async () => {
    useAppStatus.getState().setAppStatus([
        live({
            deploymentStatus: "UNKNOWN",
            replicas: 1,
            readyReplicas: 0,
            serverReason: "node-1 was lost, so the Replica there serves nothing.",
        }),
    ]);
    show();
    const label = screen.getByText("Unknown");
    fireEvent.focus(label.parentElement as HTMLElement);
    expect((await screen.findByRole("tooltip")).textContent).toBe(
        "node-1 was lost, so the Replica there serves nothing.",
    );
});

it("names the Server a partly ready App's missing Replica is on", async () => {
    useAppStatus
        .getState()
        .setAppStatus([live({ replicas: 2, readyReplicas: 1, serverReason: "node-2 can't be reached." })]);
    show();
    const label = screen.getByText("Running · 1 of 2 Replicas ready");
    fireEvent.focus(label.parentElement as HTMLElement);
    expect((await screen.findByRole("tooltip")).textContent).toBe(
        "1 of 2 Replicas ready. The App runs on the ready ones.\nnode-2 can't be reached.",
    );
});

it("does not call a deploy in progress partly ready, and says how far its rollout got", () => {
    useAppStatus.getState().setAppStatus([live({ deploymentStatus: "DEPLOYING", replicas: 3, readyReplicas: 1 })]);
    show();
    expect(screen.getByText("Deploying · 1 of 3 Replicas")).toBeTruthy();
    expect(screen.queryByText(/Replicas ready/)).toBeNull();

    act(() => useAppStatus.getState().updateAppStatus(live({ deploymentStatus: "DEPLOYING", readyReplicas: 3 })));
    expect(screen.getByText("Deploying")).toBeTruthy();
});

it("says Running, never Failed, for an App whose last deploy failed while it still serves", async () => {
    useAppStatus.getState().setAppStatus([live({ deploymentStatus: "ERROR", replicas: 2, readyReplicas: 2 })]);
    show();
    const label = screen.getByText("Running");
    expect(label.previousElementSibling?.className).toContain("bg-success");
    expect(screen.queryByText("Failed")).toBeNull();
    fireEvent.focus(label.parentElement as HTMLElement);
    expect((await screen.findByRole("tooltip")).textContent).toBe(
        "Last deploy failed. Still serving the previous Deployment.",
    );
});

it("says Failed for a failed deploy with nothing serving", () => {
    useAppStatus.getState().setAppStatus([live({ deploymentStatus: "ERROR", replicas: 1, readyReplicas: 0 })]);
    show();
    expect(screen.getByText(describeStatus("app", "ERROR").label)).toBeTruthy();
    expect(screen.queryByText("Running")).toBeNull();
});

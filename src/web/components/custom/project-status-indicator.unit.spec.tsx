import { act, cleanup, render, screen } from "@testing-library/react";
import { Profiler } from "react";
import type { AppLiveStatusModel } from "@/shared/model/app-live-status.model";
import { useAppStatus } from "@/web/lib/states/zustand.states";
import ProjectStatusIndicator, { useProjectAppCount } from "./project-status-indicator";

afterEach(cleanup);
beforeEach(() => useAppStatus.setState({ appStatus: new Map(), isLoading: true }));

const status = (appId: string, projectId: string, deploymentStatus: string) =>
    ({ appId, projectId, deploymentStatus }) as AppLiveStatusModel;

function ProjectAppCount({ appCount }: { appCount: number }) {
    return <>{useProjectAppCount("p1", appCount)}</>;
}

it("says it is checking until statuses load, then that the Project has no Apps", () => {
    render(<ProjectStatusIndicator projectId="p1" appCount={1} />);
    expect(screen.getByText("Checking status…")).toBeTruthy();
    act(() => useAppStatus.getState().setAppStatus([status("other", "p2", "DEPLOYED")]));
    expect(screen.getByText("No Apps yet")).toBeTruthy();
});

it("renders again only when its own Project's counts change", () => {
    useAppStatus.getState().setAppStatus([status("a", "p1", "DEPLOYED"), status("e", "p2", "BUILDING")]);
    const onRender = vi.fn();
    render(
        <Profiler id="card" onRender={onRender}>
            <ProjectStatusIndicator projectId="p1" appCount={1} />
        </Profiler>,
    );
    act(() => useAppStatus.getState().updateAppStatus(status("e", "p2", "DEPLOYED")));
    act(() => useAppStatus.getState().updateAppStatus({ ...status("a", "p1", "DEPLOYED"), readyReplicas: 1 }));
    expect(onRender).toHaveBeenCalledTimes(1);
    act(() => useAppStatus.getState().updateAppStatus(status("a", "p1", "ERROR")));
    expect(onRender).toHaveBeenCalledTimes(2);
});

it("says an empty Project has no Apps without waiting for live status", () => {
    render(<ProjectStatusIndicator projectId="p1" appCount={0} />);
    expect(screen.getByText("No Apps yet")).toBeTruthy();
});

it("counts the Project's running, working and failed Apps into a segmented bar", () => {
    useAppStatus
        .getState()
        .setAppStatus([
            status("a", "p1", "DEPLOYED"),
            status("b", "p1", "BUILDING"),
            status("c", "p1", "ERROR"),
            status("d", "p1", "SHUTDOWN"),
            status("e", "p2", "ERROR"),
        ]);
    const { container } = render(<ProjectStatusIndicator projectId="p1" appCount={4} />);
    expect(container.querySelector("p")?.textContent).toBe("1 of 4 Apps running · 1 failed");
    const widths = [...container.querySelectorAll<HTMLElement>(".h-full")].map((segment) => segment.style.width);
    expect(widths).toEqual(["25%", "25%", "25%"]);
});

it("uses the singular for one App and hides empty segments and the failure count", () => {
    useAppStatus.getState().setAppStatus([status("a", "p1", "DEPLOYED")]);
    const { container } = render(<ProjectStatusIndicator projectId="p1" appCount={4} />);
    expect(container.querySelector("p")?.textContent).toBe("1 of 1 App running");
    expect(container.querySelectorAll(".h-full")).toHaveLength(1);
});

it("prefers the live App count over the page's cached one, so both numbers agree", () => {
    render(<ProjectAppCount appCount={2} />);
    expect(screen.getByText("2")).toBeTruthy();

    act(() =>
        useAppStatus
            .getState()
            .setAppStatus([status("a", "p1", "DEPLOYED"), status("b", "p1", "DEPLOYED"), status("c", "p1", "ERROR")]),
    );

    expect(screen.getByText("3")).toBeTruthy();
});

import { act, render } from "@testing-library/react";
import { useAppStatus } from "@/web/lib/states/zustand.states";
import { AimedAppContext } from "./aimed-app";
import { TrafficEdge } from "./traffic-edge";

afterEach(() => useAppStatus.setState({ appStatus: new Map() }));

const route = { d: "M0 0H10", head: "M10 0" };
/** Whether the line from web to db moves. */
function moving({ aimed, onPath }: { aimed?: string; onPath?: boolean } = {}) {
    const { container } = render(
        <AimedAppContext.Provider value={aimed}>
            <svg>
                <title>Lines</title>
                <TrafficEdge source="web" target="db" data={{ route, onPath } as never} />
            </svg>
        </AimedAppContext.Provider>,
    );
    return () => container.querySelector(".fastploy-traffic-moving") !== null;
}

it("moves a line only while an App at its end is aimed at, deploying or open", () => {
    expect(moving()()).toBe(false);
    expect(moving({ aimed: "api" })()).toBe(false);
    expect(moving({ aimed: "web" })()).toBe(true);
    expect(moving({ aimed: "db" })()).toBe(true);
    expect(moving({ onPath: true })()).toBe(true);
    // Another App is open: this line is faint, so it stays at rest.
    expect(moving({ aimed: "web", onPath: false })()).toBe(false);

    const line = moving();
    const deploy = (deploymentStatus: string) =>
        act(() => useAppStatus.setState({ appStatus: new Map([["db", { appId: "db", deploymentStatus } as never]]) }));
    deploy("DEPLOYING");
    expect(line()).toBe(true);
    deploy("DEPLOYED");
    expect(line()).toBe(false);
});

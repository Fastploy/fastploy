import { appState, cellLayout, cellState, isServing, liveAppState, liveCellState } from "./app-state.utils";

it("groups live statuses into the states the Overview and the Projects show", () => {
    expect(
        ["DEPLOYED", "BUILDING", "PENDING", "ERROR", "SHUTDOWN", "SHUTTING_DOWN", "UNKNOWN", undefined].map((s) =>
            appState(s as never),
        ),
    ).toEqual(["running", "busy", "busy", "failed", "stopped", "stopped", "unknown", "checking"]);
});

it("draws a running App whose newest deploy failed as still serving, and deploying as its own state", () => {
    expect(cellState("running", false)).toBe("running");
    expect(cellState("running", true)).toBe("attn");
    // A failed App is failed, whatever its newest deploy did.
    expect(cellState("failed", true)).toBe("failed");
    expect(cellState("busy", false)).toBe("deploying");
    expect(cellState("stopped", false)).toBe("stopped");
    expect(cellState("unknown", false)).toBe("unknown");
    expect(cellState("checking", true)).toBe("checking");
});

it("draws a failed deploy as still serving while its App has a ready Replica", () => {
    expect(liveCellState("ERROR", true)).toBe("attn");
    expect(liveCellState("ERROR", false)).toBe("failed");
    expect(liveCellState("DEPLOYED", true)).toBe("running");
    expect(liveCellState("BUILDING", true)).toBe("deploying");
    expect(liveCellState(undefined, false)).toBe("checking");
});

it("reads a failed deploy whose App still serves as running with a failed last deploy, and nothing else as one", () => {
    expect(liveAppState("ERROR", true)).toEqual({ state: "running", lastDeployFailed: true });
    expect(liveAppState("ERROR", false)).toEqual({ state: "failed", lastDeployFailed: false });
    expect(liveAppState("DEPLOYED", true)).toEqual({ state: "running", lastDeployFailed: false });
    expect(liveAppState(undefined, false)).toEqual({ state: "checking", lastDeployFailed: false });
    expect(isServing({ readyReplicas: 2 })).toBe(true);
    expect(isServing({})).toBe(false);
    expect(isServing(undefined)).toBe(false);
});

it("fits ten cells on a line and six on a phone, the last one counting the rest", () => {
    expect(cellLayout(4)).toEqual({ rendered: 4, phoneFrom: 4, wideMore: 0, phoneMore: 0 });
    expect(cellLayout(6)).toEqual({ rendered: 6, phoneFrom: 6, wideMore: 0, phoneMore: 0 });
    expect(cellLayout(7)).toEqual({ rendered: 7, phoneFrom: 5, wideMore: 0, phoneMore: 2 });
    expect(cellLayout(10)).toEqual({ rendered: 10, phoneFrom: 5, wideMore: 0, phoneMore: 5 });
    expect(cellLayout(17)).toEqual({ rendered: 9, phoneFrom: 5, wideMore: 8, phoneMore: 12 });
});

import type { AppLiveStatusModel } from "@/shared/model/app-live-status.model";
import { appState, cellState, liveCellState } from "./app-state.utils";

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
    const status = (deploymentStatus: string, readyReplicas?: number) =>
        ({ deploymentStatus, readyReplicas }) as AppLiveStatusModel;
    expect(liveCellState(status("ERROR", 2))).toBe("attn");
    expect(liveCellState(status("ERROR", 0))).toBe("failed");
    expect(liveCellState(status("ERROR"))).toBe("failed");
    expect(liveCellState(status("DEPLOYED", 1))).toBe("running");
    expect(liveCellState(status("BUILDING", 1))).toBe("deploying");
    expect(liveCellState(undefined)).toBe("checking");
});

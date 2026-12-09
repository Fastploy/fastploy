import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import type { GlobalBuildJobModel } from "@/shared/model/global-build-job.model";

vi.mock("@/web/components/custom/build-logs-streamed", () => ({
    default: ({ deploymentId }: { deploymentId: string }) => <p>Log of {deploymentId}</p>,
}));

import { BuildLogsDialog } from "./build-logs-dialog";

const build = (overrides: Partial<GlobalBuildJobModel> = {}) =>
    ({
        name: "b1",
        appName: "web",
        deploymentId: "d1",
        startTime: new Date("2026-10-01T10:00:00Z"),
        ...overrides,
    }) as GlobalBuildJobModel;

afterEach(cleanup);

it("renders nothing without a build", () => {
    const { container } = render(<BuildLogsDialog onClose={vi.fn()} />);
    expect(container.innerHTML).toBe("");
});

it("streams a build's log under one title and closes", () => {
    const onClose = vi.fn();
    render(<BuildLogsDialog build={build()} onClose={onClose} />);
    expect(screen.getByRole("heading", { name: "Build logs" })).toBeTruthy();
    expect(screen.getByText("Log of d1")).toBeTruthy();
    fireEvent.keyDown(document.activeElement ?? document.body, { key: "Escape" });
    expect(onClose).toHaveBeenCalled();
});

it("says when a build's logs are gone, and names a deleted App plainly", () => {
    render(<BuildLogsDialog build={build({ deploymentId: "", orphaned: true })} onClose={vi.fn()} />);
    expect(screen.getByText("Logs for this build are no longer available.")).toBeTruthy();
    expect(screen.getByText(/Deleted App/)).toBeTruthy();
});

import { cleanup, render, screen, within } from "@testing-library/react";
import { InstallProgress } from "./install-progress";

afterEach(cleanup);

it("shows nothing before the installer's first report", () => {
    const { container } = render(<InstallProgress steps={[]} />);
    expect(container.innerHTML).toBe("");
});

it("lists each reported step in order with its state, and the reason a step failed", () => {
    const refusals = "cgroups: /sys/fs/cgroup is tmpfs, not cgroup v2, …\nPorts: 80/tcp already bound, …";
    render(
        <InstallProgress
            steps={[
                { step: "preflight", state: "SUCCEEDED", detail: "Every check passed." },
                { step: "enroll", state: "SKIPPED", detail: "Already done." },
                { step: "session", state: "RUNNING", detail: null },
                { step: "packages", state: "FAILED", detail: refusals },
            ]}
        />,
    );
    const items = within(screen.getByRole("list", { name: "Install progress" })).getAllByRole("listitem");
    expect(items.map((item) => item.textContent)).toEqual([
        "Check the Server",
        "Join the Compute",
        "Connect to Fastploy",
        `Install system packages${refusals}`,
    ]);
    expect(within(items[0] as HTMLElement).getByRole("img", { name: "Done" })).toBeTruthy();
    expect(within(items[1] as HTMLElement).getByRole("img", { name: "Done" })).toBeTruthy();
    expect(within(items[2] as HTMLElement).getByRole("status", { name: "In progress" })).toBeTruthy();
    expect(within(items[3] as HTMLElement).getByRole("img", { name: "Failed" })).toBeTruthy();
    expect(screen.queryByText("Every check passed.")).toBeNull();
});

import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { createTestRouter } from "@/__tests__/router-test.utils";
import type { DeploymentActivityModel } from "@/shared/model/deployment-activity.model";
import { TooltipProvider } from "@/web/components/ui/tooltip";
import { useDeploymentActivity } from "@/web/lib/states/zustand.states";
import DeploymentActivityWatcher, { DeploymentActivityButton } from "./deployment-activity-panel";

const mocks = vi.hoisted(() => ({ error: vi.fn() }));
vi.mock("sonner", () => ({ toast: { error: mocks.error } }));

const activity = (overrides: Partial<DeploymentActivityModel>): DeploymentActivityModel => ({
    deploymentId: "d1",
    appId: "app-1",
    appName: "api",
    projectId: "p1",
    projectName: "Shop",
    environmentId: "env-1",
    status: "BUILDING",
    ...overrides,
});

beforeEach(() => {
    vi.clearAllMocks();
    useDeploymentActivity.setState({ activities: [] });
});
afterEach(cleanup);

function renderButton() {
    return render(
        <TooltipProvider>
            <DeploymentActivityButton />
        </TooltipProvider>,
        { wrapper: createTestRouter().wrapper },
    );
}

describe("DeploymentActivityButton", () => {
    it("keeps an open list while it is read after the last deploy finishes, then goes once it closes", () => {
        useDeploymentActivity.setState({ activities: [activity({})] });
        renderButton();
        fireEvent.click(screen.getByRole("button", { name: /1 deploying/ }));
        act(() => useDeploymentActivity.setState({ activities: [activity({ status: "DEPLOYED" })] }));
        expect(screen.getByRole("button", { name: "Done" })).toBeTruthy();
        expect(screen.getByRole("link", { name: "All Deployments" })).toBeTruthy();
        fireEvent.keyDown(document.activeElement ?? document.body, { key: "Escape" });
        expect(screen.queryByRole("button")).toBeNull();
    });

    it("shows nothing while nothing deploys", () => {
        useDeploymentActivity.setState({ activities: [activity({ status: "DEPLOYED" })] });
        const { container } = renderButton();
        expect(container.textContent).toBe("");
        expect(screen.queryByRole("button")).toBeNull();
    });

    it("counts deploys in progress, and lists them above what finished in the last hour, each linked to its log", () => {
        vi.useFakeTimers({ now: new Date("2026-09-16T12:00:00Z"), toFake: ["Date"] });
        useDeploymentActivity.setState({
            activities: [
                activity({ startedAt: "2026-09-16T11:58:55Z" }),
                activity({ deploymentId: "d2", appName: "web", status: "DEPLOYING" }),
                activity({
                    deploymentId: "d3",
                    environmentId: "env",
                    status: "ERROR",
                    startedAt: "2026-09-16T11:30:00Z",
                }),
                activity({ deploymentId: "d4", status: "SHUTDOWN", startedAt: "2026-09-16T11:40:00Z" }),
                // Finished more than an hour ago, or without a start: no longer recent.
                activity({ deploymentId: "d5", status: "DEPLOYED", startedAt: "2026-09-16T10:00:00Z" }),
                activity({ deploymentId: "d6", status: "DEPLOYED" }),
            ],
        });
        renderButton();
        fireEvent.click(screen.getByRole("button", { name: "2 deploying" }));
        expect(screen.getByText("In progress")).toBeTruthy();
        expect(screen.getByText("Last hour")).toBeTruthy();
        const links = screen.getAllByRole("link");
        expect(links.map((link) => link.getAttribute("href"))).toEqual([
            "/p1/env-1/app-1/deployments?logs=d1",
            "/p1/env-1/app-1/deployments?logs=d2",
            "/p1/env/app-1/deployments?logs=d3",
            "/p1/env-1/app-1/deployments?logs=d4",
            "/deployments",
        ]);
        expect(links[0].textContent).toContain("Building · 1:05");
        // A deploy without a start shows no clock.
        expect(links[1].textContent).toMatch(/Deploying$/);
        expect(links[2].textContent).toContain("Failed");
        expect(links[2].textContent).toContain("30 minutes ago");
        // A stopped App's latest Deployment was stopped, not replaced.
        expect(links[3].textContent).toContain("Stopped");
        expect(links[3].textContent).not.toContain("Replaced");
        vi.useRealTimers();

        fireEvent.click(screen.getByRole("link", { name: /All Deployments/ }));
        expect(screen.queryByText("In progress")).toBeNull();
    });
});

describe("DeploymentActivityWatcher", () => {
    it("toasts only when a deploy it saw in progress fails, with a way to its log", () => {
        useDeploymentActivity.setState({
            activities: [activity({}), activity({ deploymentId: "d2", status: "ERROR" })],
        });
        const routing = createTestRouter();
        render(<DeploymentActivityWatcher />, { wrapper: routing.wrapper });
        expect(mocks.error).not.toHaveBeenCalled();

        act(() =>
            useDeploymentActivity.setState({
                activities: [activity({ status: "ERROR" }), activity({ deploymentId: "d2", status: "ERROR" })],
            }),
        );
        expect(mocks.error).toHaveBeenCalledExactlyOnceWith("api failed to deploy", {
            id: "deploy-failed-d1",
            description: "Shop",
            action: { label: "View logs", onClick: expect.any(Function) },
        });
        mocks.error.mock.calls[0][1].action.onClick();
        expect(routing.navigate).toHaveBeenCalledWith(
            expect.objectContaining({ href: "/p1/env-1/app-1/deployments?logs=d1" }),
        );

        act(() => useDeploymentActivity.setState({ activities: [activity({ status: "ERROR" })] }));
        expect(mocks.error).toHaveBeenCalledOnce();
    });
});

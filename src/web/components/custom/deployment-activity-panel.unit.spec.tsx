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
    it("explains an empty list", () => {
        renderButton();
        fireEvent.click(screen.getByRole("button", { name: "Deployments" }));
        expect(screen.getByText("No recent Deployments")).toBeTruthy();
        expect(screen.queryByRole("button", { name: "Clear" })).toBeNull();
    });

    it("counts deploys in progress and links each deploy to its log", () => {
        vi.useFakeTimers({ now: new Date("2026-09-16T12:00:00Z"), toFake: ["Date"] });
        useDeploymentActivity.setState({
            activities: [
                activity({ startedAt: "2026-09-16T11:58:55Z" }),
                activity({
                    deploymentId: "d2",
                    environmentId: "env",
                    status: "ERROR",
                    startedAt: "2026-09-16T10:00:00Z",
                }),
                activity({ deploymentId: "d3", status: "DEPLOYED" }),
                activity({ deploymentId: "d4", status: "SHUTDOWN" }),
            ],
        });
        renderButton();
        const trigger = screen.getByRole("button", { name: "Deployments, 1 in progress" });
        expect(trigger.querySelector(".animate-ping")).toBeTruthy();
        fireEvent.click(trigger);
        const links = screen.getAllByRole("link");
        expect(links[0].getAttribute("href")).toBe("/p1/env-1/app-1/deployments?logs=d1");
        expect(links[0].textContent).toContain("1:05");
        expect(links[0].querySelector(".text-info")?.textContent).toBe("Building");
        expect(links[1].getAttribute("href")).toBe("/p1/env/app-1/deployments?logs=d2");
        expect(links[1].querySelector(".text-danger")?.textContent).toBe("Failed");
        expect(links[1].textContent).toContain("2 hours ago");
        // A Deployment, in the Deployments page's word: the App it runs is Running, the Deployment Deployed.
        expect(links[2].textContent).toContain("Deployed");
        expect(links[2].querySelector(".text-info, .text-danger")).toBeNull();
        // A stopped App's latest Deployment was stopped, not replaced.
        expect(links[3].textContent).toContain("Stopped");
        expect(links[3].textContent).not.toContain("Replaced");
        expect(links[4].getAttribute("href")).toBe("/deployments");
        vi.useRealTimers();

        fireEvent.click(screen.getByRole("button", { name: "Clear" }));
        expect(useDeploymentActivity.getState().activities).toEqual([]);
        fireEvent.click(screen.getByRole("link", { name: /All deployments/ }));
        expect(screen.queryByText("All deployments")).toBeNull();
    });

    it("shows no time for a deploy without a start", () => {
        useDeploymentActivity.setState({
            activities: [activity({}), activity({ deploymentId: "d2", status: "SHUTDOWN" })],
        });
        renderButton();
        fireEvent.click(screen.getByRole("button", { name: "Deployments, 1 in progress" }));
        for (const link of screen.getAllByRole("link").slice(0, 2)) {
            expect(link.querySelector(".tabular-nums")?.textContent).toBe("");
        }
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

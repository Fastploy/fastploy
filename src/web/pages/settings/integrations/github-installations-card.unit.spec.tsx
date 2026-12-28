import { fireEvent, render as rtlRender, screen, waitFor } from "@testing-library/react";
import type { ReactElement } from "react";
import { createTestApi } from "@/__tests__/api-test-client";
import { createTestRouter } from "@/__tests__/router-test.utils";
import { appContracts } from "@/shared/contracts/app";
import type { GitHubInstallationHealthModel } from "@/shared/model/github-app.model";
import { TooltipProvider } from "@/web/components/ui/tooltip";
import GitHubInstallationsCard from "./github-installations-card";

const mocks = vi.hoisted(() => ({ refresh: vi.fn(), remove: vi.fn(), confirm: vi.fn(), connect: vi.fn() }));
vi.mock("@/web/lib/states/zustand.states", () => ({
    useConfirmDialog: { getState: () => ({ openConfirmDialog: mocks.confirm }) },
}));
const connected: GitHubInstallationHealthModel = {
    id: "local",
    installationId: "123",
    accountLogin: "alex",
    accountType: "User",
    repositorySelection: "all",
    suspendedAt: null,
    removedAt: null,
    connectionStatus: "connected",
    managementUrl: "https://github.com/settings/installations/123",
};
const removed: GitHubInstallationHealthModel = {
    ...connected,
    managementUrl: undefined,
    connectionStatus: "removed",
    removedAt: new Date(),
};

let api = createTestApi();
const Routing = createTestRouter().wrapper;
const render = (ui: ReactElement) => {
    const view = rtlRender(<TooltipProvider>{ui}</TooltipProvider>, {
        wrapper: ({ children }) => (
            <Routing>
                <api.wrapper>{children}</api.wrapper>
            </Routing>
        ),
    });
    return { ...view, rerender: (next: ReactElement) => view.rerender(<TooltipProvider>{next}</TooltipProvider>) };
};
/** Opens the accounts dialog, unless it is open already. */
const configure = () => {
    if (!screen.queryByRole("dialog")) fireEvent.click(screen.getByRole("button", { name: "Configure GitHub" }));
};
const openRowMenu = () => {
    configure();
    fireEvent.keyDown(screen.getByRole("button", { name: "alex connection options" }), { key: "ArrowDown" });
};
/** The service row's state line, beside the GitHub mark. */
const state = () => document.querySelector("[data-service='GitHub'] .stack-2")?.textContent;

describe("GitHub connections card", () => {
    beforeEach(() => {
        vi.clearAllMocks();
        api = createTestApi();
        api.answer(appContracts.refreshGitHubInstallations, () => mocks.refresh());
        api.answer(appContracts.removeGitHubInstallation, ({ body }) => mocks.remove((body as { id: string }).id));
        mocks.refresh.mockResolvedValue([removed]);
        mocks.remove.mockResolvedValue(undefined);
        mocks.confirm.mockResolvedValue(true);
    });
    it("checks once after mount and keeps the result when server revalidation returns another snapshot", async () => {
        mocks.refresh.mockResolvedValue([connected]);
        const snapshot: GitHubInstallationHealthModel = {
            ...connected,
            connectionStatus: "checking",
            managementUrl: undefined,
        };
        const view = render(<GitHubInstallationsCard configured initialInstallations={[snapshot]} />);
        await waitFor(() => expect(state()).toBe("GitHubConnectedalex"));
        view.rerender(<GitHubInstallationsCard configured initialInstallations={[{ ...snapshot }]} />);
        expect(state()).toBe("GitHubConnectedalex");
        expect(mocks.refresh).toHaveBeenCalledTimes(1);
    });

    it("claims no connected count while installations are still being checked", () => {
        mocks.refresh.mockReturnValue(new Promise(() => {}));
        render(
            <GitHubInstallationsCard
                configured
                initialInstallations={[{ ...connected, connectionStatus: "checking", managementUrl: undefined }]}
            />,
        );
        expect(state()).toBe("GitHubChecking…");
    });

    it("does not count or link an uninstalled connection as active", () => {
        render(<GitHubInstallationsCard configured initialInstallations={[removed]} />);
        expect(state()).toBe("GitHubNeeds attentionalex");
        configure();
        expect(screen.getByText("Uninstalled")).toBeTruthy();
        openRowMenu();
        expect(screen.queryByRole("menuitem", { name: /Choose repositories on GitHub/ })).toBeNull();
        expect(screen.getByRole("menuitem", { name: "Remove connection" }).getAttribute("aria-disabled")).toBeNull();
    });
    it("refreshes provider status when returning from GitHub", async () => {
        mocks.refresh.mockResolvedValueOnce([connected]);
        render(<GitHubInstallationsCard configured initialInstallations={[connected]} />);
        await waitFor(() => expect(mocks.refresh).toHaveBeenCalledTimes(1));
        openRowMenu();
        expect(
            (await screen.findByRole("menuitem", { name: /Choose repositories on GitHub/ })).getAttribute("href"),
        ).toBe(connected.managementUrl);
        fireEvent.keyDown(document.activeElement ?? document.body, { key: "Escape" });
        fireEvent.focus(window);
        await waitFor(() => expect(screen.getByText("Uninstalled")).toBeTruthy());
        expect(state()).toBe("GitHubNeeds attentionalex");
    });
    it("refreshes explicitly and presents verification failures without a false active count", async () => {
        mocks.refresh.mockResolvedValue([{ ...connected, connectionStatus: "unverified", managementUrl: undefined }]);
        render(<GitHubInstallationsCard configured initialInstallations={[connected]} />);
        configure();
        await waitFor(() => expect(screen.getByText("Couldn’t verify")).toBeTruthy());
        expect(state()).toBe("GitHubNeeds attentionalex");
    });
    it("removes a local connection only after confirmation and reloads the list", async () => {
        render(<GitHubInstallationsCard configured initialInstallations={[removed]} />);
        configure();
        await waitFor(() => expect(screen.getByText("Uninstalled")).toBeTruthy());
        await waitFor(() => expect(mocks.refresh).toHaveBeenCalledTimes(1));
        mocks.refresh.mockResolvedValue([]);
        openRowMenu();
        fireEvent.click(await screen.findByRole("menuitem", { name: "Remove connection" }));
        // With no account left, the row offers Connect again in place of Configure.
        await waitFor(() => expect(screen.getByRole("button", { name: "Connect" })).toBeTruthy());
        expect(mocks.confirm).toHaveBeenCalledOnce();
        expect(mocks.remove).toHaveBeenCalledExactlyOnceWith("local");
    });
    it("keeps the connection when removal is cancelled", async () => {
        mocks.confirm.mockResolvedValue(false);
        render(<GitHubInstallationsCard configured initialInstallations={[removed]} />);
        openRowMenu();
        fireEvent.click(await screen.findByRole("menuitem", { name: "Remove connection" }));
        await waitFor(() => expect(mocks.confirm).toHaveBeenCalled());
        expect(mocks.remove).not.toHaveBeenCalled();
    });
    it("says what connecting GitHub does and links to what the GitHub App can access", () => {
        render(<GitHubInstallationsCard configured initialInstallations={[]} />);
        expect(screen.getByText(/Deploys the repositories you choose on GitHub\./)).toBeTruthy();
        expect(screen.getByRole("link", { name: "What it can access" }).getAttribute("href")).toBe(
            "/docs/dashboard#what-the-github-app-can-access",
        );
        expect(screen.getByRole("button", { name: "Connect" })).toBeTruthy();
        expect(screen.queryByRole("button", { name: "Configure GitHub" })).toBeNull();
    });
    it("tells a tenant GitHub is not available and offers no button", () => {
        render(<GitHubInstallationsCard configured={false} initialInstallations={[]} />);
        expect(screen.getByText("Isn't available on this Fastploy yet.")).toBeTruthy();
        expect(screen.queryByRole("button")).toBeNull();
    });
});

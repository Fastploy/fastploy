import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";

const mocks = vi.hoisted(() => ({
    run: vi.fn(),
    fromAction: vi.fn(),
    confirm: vi.fn(),
    start: vi.fn(),
    disconnect: vi.fn(),
    assign: vi.fn(),
}));
vi.mock("@/web/lib/utils/toast.utils", () => ({ Toast: { fromMutation: mocks.fromAction } }));
vi.mock("@/web/lib/states/zustand.states", () => ({
    useConfirmDialog: { getState: () => ({ openConfirmDialog: mocks.confirm }) },
}));

import { createTestApi } from "@/__tests__/api-test-client";
import { createTestRouter } from "@/__tests__/router-test.utils";
import { ApiProblem } from "@/shared/api/problem";
import { appContracts } from "@/shared/contracts/app";
import type { ZeeliVaultInstallationView } from "@/shared/model/zeeli-vault.model";
import { TooltipProvider } from "@/web/components/ui/tooltip";
import ZeeliVaultCard, { ZeeliVaultCardLoading } from "./zeeli-vault-card";

const Routing = createTestRouter().wrapper;
let api = createTestApi();
const show = (view: ZeeliVaultInstallationView | null) =>
    render(
        <TooltipProvider>
            <ZeeliVaultCard view={view} />
        </TooltipProvider>,
        {
            wrapper: ({ children }) => (
                <Routing>
                    <api.wrapper>{children}</api.wrapper>
                </Routing>
            ),
        },
    );

const installed: ZeeliVaultInstallationView = {
    vaultOrganizationName: "Northwind",
    createdAt: new Date("2026-09-27T10:00:00Z"),
    reach: { selection: "selected", projectNames: ["shop", "blog"] },
};

describe("ZeeliVaultCard", () => {
    beforeEach(() => {
        vi.clearAllMocks();
        api = createTestApi();
        api.answer(appContracts.startZeeliVaultInstall, async () => {
            const url = await mocks.run();
            return url instanceof ApiProblem ? url : { url };
        });
        api.answer(appContracts.disconnectZeeliVaultInstallation, async () => (await mocks.disconnect()) ?? {});
        vi.stubGlobal("location", Object.assign(new URL("http://localhost/"), { assign: mocks.assign }));
        mocks.fromAction.mockImplementation((action: () => unknown) => Promise.resolve(action()));
    });
    afterEach(() => {
        cleanup();
        vi.unstubAllGlobals();
    });

    it("connects the Organization by continuing at Vault, and stays usable when that fails", async () => {
        mocks.run
            .mockReturnValueOnce(new ApiProblem(503, { detail: "Zeeli Vault isn't set up." }))
            .mockResolvedValueOnce("https://vault.test/install");
        show(null);
        expect(screen.getByText(/Keep Environment secrets in Zeeli Vault/)).toBeTruthy();
        const connect = screen.getByRole("button", { name: "Connect" });
        fireEvent.click(connect);
        await waitFor(() => expect(connect.hasAttribute("disabled")).toBe(false));
        expect(mocks.assign).not.toHaveBeenCalled();
        fireEvent.click(connect);
        await waitFor(() => expect(mocks.assign).toHaveBeenCalledWith("https://vault.test/install"));
        expect(mocks.run).toHaveBeenCalledTimes(2);
    });

    it("shows the Vault organization and the projects it reads, and asks before disconnecting", async () => {
        mocks.confirm.mockResolvedValueOnce(false).mockResolvedValueOnce(true);
        show(installed);
        expect(screen.getByText("Connected")).toBeTruthy();
        fireEvent.click(screen.getByRole("button", { name: "Configure Zeeli Vault" }));
        expect(screen.getByText(/^shop, blog · Connected on /)).toBeTruthy();
        expect(screen.getByRole("button", { name: "Choose Vault projects" })).toBeTruthy();
        const disconnect = () => {
            fireEvent.keyDown(screen.getByRole("button", { name: "Zeeli Vault options" }), { key: "ArrowDown" });
            fireEvent.click(screen.getByRole("menuitem", { name: "Disconnect" }));
        };
        disconnect();
        await waitFor(() => expect(mocks.confirm).toHaveBeenCalledTimes(1));
        expect(mocks.confirm.mock.calls[0][0].title).toBe("Disconnect Northwind?");
        expect(mocks.disconnect).not.toHaveBeenCalled();
        disconnect();
        await waitFor(() => expect(mocks.disconnect).toHaveBeenCalledTimes(1));
    });

    it("says when the installation reaches every project, or cannot be read", () => {
        show({ ...installed, reach: { selection: "all", projectNames: [] } });
        fireEvent.click(screen.getByRole("button", { name: "Configure Zeeli Vault" }));
        expect(screen.getByText(/^All Vault projects · Connected on /)).toBeTruthy();
        cleanup();
        show({ ...installed, reach: undefined, problem: "Zeeli Vault no longer has this installation." });
        expect(screen.getByText("Needs attention")).toBeTruthy();
        fireEvent.click(screen.getByRole("button", { name: "Configure Zeeli Vault" }));
        expect(screen.getByText("Zeeli Vault no longer has this installation.")).toBeTruthy();
    });

    it("says it is checking while Zeeli Vault answers, with no action yet", () => {
        render(<ZeeliVaultCardLoading />, { wrapper: Routing });
        expect(screen.getByText("Zeeli Vault")).toBeTruthy();
        expect(screen.getByText("Checking…")).toBeTruthy();
        expect(screen.queryByRole("button")).toBeNull();
    });
});

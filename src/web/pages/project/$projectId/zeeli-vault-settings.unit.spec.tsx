import { act, render as baseRender, cleanup, fireEvent, screen, waitFor } from "@testing-library/react";
import { createTestApi } from "@/__tests__/api-test-client";
import { createTestRouter } from "@/__tests__/router-test.utils";
import type { Contract } from "@/shared/api/contract";
import { ApiProblem } from "@/shared/api/problem";
import { appContracts } from "@/shared/contracts/app";
import { TooltipProvider } from "@/web/components/ui/tooltip";
import { ZeeliVaultConnectNotice, ZeeliVaultSettings } from "./zeeli-vault-settings";

let api: ReturnType<typeof createTestApi>;
const render = (ui: React.ReactElement) => {
    const routing = createTestRouter(`/project-1/env-1?${mocks.search}`);
    return baseRender(ui, {
        wrapper: ({ children }) => (
            <routing.wrapper>
                <api.wrapper>
                    <TooltipProvider>{children}</TooltipProvider>
                </api.wrapper>
            </routing.wrapper>
        ),
    });
};
const callsOf = (contract: Contract) => api.calls.filter((call) => call.contract === contract);
const refused = () => new ApiProblem(400, { detail: "Zeeli Vault could not be reached." });

const mocks = vi.hoisted(() => ({
    search: "environment=env-1",
    toastSuccess: vi.fn(),
}));
vi.mock("@/web/lib/utils/toast.utils", () => ({
    Toast: { fromMutation: (run: () => Promise<unknown>) => run().catch(() => undefined) },
}));
vi.mock("sonner", () => ({ toast: { success: mocks.toastSuccess, error: vi.fn() } }));

const link = {
    vaultOrganizationName: "Acme",
    vaultProjectName: "api",
    vaultEnvironmentName: "production",
    autoDeploy: false,
    latestVersion: 12,
    lastCheckedAt: new Date(Date.now() - 5 * 60_000),
    lastError: null,
    disconnectedAt: null,
};

beforeEach(() => {
    api = createTestApi();
    api.answer(appContracts.getZeeliVaultChoices, { choices: null });
});

afterEach(() => {
    cleanup();
    vi.clearAllMocks();
    vi.unstubAllGlobals();
    mocks.search = "environment=env-1";
});

describe("ZeeliVaultSettings", () => {
    it("connects by continuing at the Vault page", async () => {
        const assign = vi.fn();
        vi.stubGlobal("location", { ...window.location, assign });
        const answers = [refused(), { url: "https://vault.test/connect/fastploy?request=jwt" }];
        api.answer(appContracts.connectZeeliVault, () => answers.shift());
        render(<ZeeliVaultSettings environmentId="env-1" environmentName="Production" link={null} />);
        expect(screen.getByText("Load secrets from Zeeli Vault.")).toBeTruthy();
        const connect = await screen.findByRole("button", { name: "Connect Zeeli Vault" });
        await act(async () => fireEvent.click(connect));
        expect(assign).not.toHaveBeenCalled();
        await waitFor(() => expect(connect.hasAttribute("disabled")).toBe(false));
        await act(async () => fireEvent.click(connect));
        await waitFor(() => expect(assign).toHaveBeenCalledWith("https://vault.test/connect/fastploy?request=jwt"));
        expect(callsOf(appContracts.connectZeeliVault)[0]?.params).toEqual({ environmentId: "env-1" });
    });

    it("links through the Organization's installation to the Vault environment chosen, named like this one", async () => {
        const choices = [
            { projectId: "p1", projectName: "api", environmentId: "e1", environmentName: "staging" },
            { projectId: "p1", projectName: "api", environmentId: "e2", environmentName: "production" },
        ];
        api.answer(appContracts.getZeeliVaultChoices, { choices });
        const answers = [refused(), { vaultProjectName: "api", vaultEnvironmentName: "production" }];
        api.answer(appContracts.linkZeeliVault, () => answers.shift());
        render(<ZeeliVaultSettings environmentId="env-1" environmentName="Production" link={null} />);
        const link = await screen.findByRole("button", { name: "Link" });
        expect(screen.getByRole("combobox", { name: "Vault environment" }).textContent).toBe("api / production");
        expect(screen.queryByRole("button", { name: "Connect Zeeli Vault" })).toBeNull();
        await act(async () => fireEvent.click(link));
        await waitFor(() => expect(link.hasAttribute("disabled")).toBe(false));
        await act(async () => fireEvent.click(link));
        await waitFor(() => expect(callsOf(appContracts.linkZeeliVault)).toHaveLength(2));
        expect(callsOf(appContracts.linkZeeliVault)[1]).toMatchObject({
            params: { environmentId: "env-1" },
            body: { vaultProjectId: "p1", vaultEnvironmentId: "e2" },
        });
    });

    it("waits for a choice when no Vault environment has this name, and says when there is none", async () => {
        api.answer(appContracts.getZeeliVaultChoices, {
            choices: [{ projectId: "p1", projectName: "api", environmentId: "e1", environmentName: "staging" }],
        });
        render(<ZeeliVaultSettings environmentId="env-1" environmentName="Production" link={null} />);
        expect((await screen.findByRole("button", { name: "Link" })).hasAttribute("disabled")).toBe(true);
        cleanup();
        api = createTestApi();
        api.answer(appContracts.getZeeliVaultChoices, { choices: [] });
        render(<ZeeliVaultSettings environmentId="env-1" environmentName="Production" link={null} />);
        expect(await screen.findByText(/No Vault projects shared yet/)).toBeTruthy();
    });

    it("falls back to connecting in the browser when the installation cannot be read", async () => {
        api.answer(appContracts.getZeeliVaultChoices, refused());
        render(<ZeeliVaultSettings environmentId="env-1" environmentName="Production" link={null} />);
        await waitFor(() => expect(screen.getByRole("button", { name: "Connect Zeeli Vault" })).toBeTruthy());
    });

    it("shows the connected Vault environment, its version and when it was checked", () => {
        render(
            <ZeeliVaultSettings
                environmentId="env-1"
                environmentName="Production"
                link={{ ...link, lastError: "Zeeli Vault could not be reached." }}
            />,
        );
        expect(screen.getByText("Acme / api / production")).toBeTruthy();
        expect(screen.getByText("12")).toBeTruthy();
        expect(screen.getByText("5 minutes ago")).toBeTruthy();
        expect(screen.getByText("Zeeli Vault could not be reached.")).toBeTruthy();
        expect(screen.queryByRole("button", { name: "Connect Zeeli Vault" })).toBeNull();
    });

    it("says when Vault no longer has the link, and reconnects by dropping it", async () => {
        api.answer(appContracts.disconnectZeeliVault, { vaultError: null });
        render(
            <ZeeliVaultSettings
                environmentId="env-1"
                environmentName="Production"
                link={{ ...link, disconnectedAt: new Date() }}
            />,
        );
        expect(screen.getByText("Disconnected")).toBeTruthy();
        expect(screen.getByText("Vault removed this link, so deploys fail. Reconnect Vault.")).toBeTruthy();
        await act(async () => fireEvent.click(screen.getByRole("button", { name: "Reconnect" })));
        await waitFor(() => expect(mocks.toastSuccess).toHaveBeenCalledWith("Zeeli Vault disconnected"));
        expect(callsOf(appContracts.disconnectZeeliVault)[0]?.params).toEqual({ environmentId: "env-1" });
    });

    it("shows a link that was never read", () => {
        render(
            <ZeeliVaultSettings
                environmentId="env-1"
                environmentName="Production"
                link={{ ...link, latestVersion: null, lastCheckedAt: null }}
            />,
        );
        expect(screen.getByText("Not read yet")).toBeTruthy();
        expect(screen.getByText("Never")).toBeTruthy();
        expect(screen.queryByText("Last error")).toBeNull();
    });

    it("stores the automatic redeploy switch and says what it does", async () => {
        const answers = [{ autoDeploy: true }, refused()];
        api.answer(appContracts.setZeeliVaultAutoDeploy, () => answers.shift());
        render(<ZeeliVaultSettings environmentId="env-1" environmentName="Production" link={link} />);
        expect(screen.queryByText("Disconnected")).toBeNull();
        const toggle = screen.getByRole("switch", { name: "Deploy when Vault values change" });
        await act(async () => fireEvent.click(toggle));
        await waitFor(() =>
            expect(callsOf(appContracts.setZeeliVaultAutoDeploy)[0]).toMatchObject({
                params: { environmentId: "env-1" },
                body: { autoDeploy: true },
            }),
        );
    });

    it("asks before disconnecting", async () => {
        api.answer(appContracts.disconnectZeeliVault, { vaultError: "Vault answered 500." });
        render(<ZeeliVaultSettings environmentId="env-1" environmentName="Production" link={link} />);
        fireEvent.click(screen.getByRole("button", { name: "Disconnect" }));
        expect(screen.getByText("Deploys stop getting Vault secrets.")).toBeTruthy();
        fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
        expect(callsOf(appContracts.disconnectZeeliVault)).toHaveLength(0);
        fireEvent.click(screen.getByRole("button", { name: "Disconnect" }));
        await act(async () => fireEvent.click(screen.getByRole("button", { name: "Disconnect" })));
        await waitFor(() =>
            expect(mocks.toastSuccess).toHaveBeenCalledWith(
                "Disconnected in Fastploy. Vault answered 500. Remove the link in Zeeli Vault too.",
            ),
        );
    });

    it("shows how a connection ended once, then drops it from the address", () => {
        mocks.search = "view=list&zeeliVault=expired";
        window.history.replaceState(null, "", `/project-1/env-1?${mocks.search}`);
        render(<ZeeliVaultSettings environmentId="env-1" environmentName="Production" link={null} />);
        expect(screen.getByRole("alert").textContent).toBe(
            "The connection request expired. Connect Zeeli Vault again.",
        );
        expect(`${window.location.pathname}${window.location.search}`).toBe("/project-1/env-1?view=list");
        cleanup();
        mocks.search = "zeeliVault=connected";
        render(<ZeeliVaultSettings environmentId="env-1" environmentName="Production" link={link} />);
        expect(screen.getByRole("alert").textContent).toBe("Zeeli Vault connected.");
    });
});

describe("ZeeliVaultConnectNotice", () => {
    it("explains a connection that named no Environment, and ignores unknown values", () => {
        mocks.search = "zeeliVault=invalid";
        render(<ZeeliVaultConnectNotice />);
        expect(screen.getByRole("alert").textContent).toContain("not valid for your account");
        cleanup();
        mocks.search = "zeeliVault=toString";
        render(<ZeeliVaultConnectNotice />);
        expect(screen.queryByRole("alert")).toBeNull();
    });
});

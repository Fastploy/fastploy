import { act, render as baseRender, cleanup, fireEvent, screen, waitFor, within } from "@testing-library/react";
import type { ComponentType, ReactElement, ReactNode } from "react";
import { createTestApi } from "@/__tests__/api-test-client";
import { createTestApp } from "@/__tests__/app-test.utils";
import { createTestRouter } from "@/__tests__/router-test.utils";
import { ApiProblem } from "@/shared/api/problem";
import { appContracts } from "@/shared/contracts/app";
import type { ZeeliVaultLinkViewModel } from "@/shared/model/zeeli-vault.model";
import { TooltipProvider } from "@/web/components/ui/tooltip";

const mocks = vi.hoisted(() => ({ keys: vi.fn(), save: vi.fn(), saved: vi.fn() }));
vi.mock("../deploy-now", () => ({ deployNowAction: () => ({ label: "Deploy now", onClick: vi.fn() }) }));
vi.mock("sonner", () => ({ toast: { success: mocks.saved } }));

import ZeeliVaultSelection from "./zeeli-vault-selection";

let routing = createTestRouter();
/** Renders inside a test router, as links and navigation hooks need, around the spec's own wrapper if it gives one. */
function render(ui: ReactElement, options: { wrapper?: ComponentType<{ children: ReactNode }> } = {}) {
    routing = createTestRouter();
    const Inner = options.wrapper;
    return baseRender(ui, {
        wrapper: ({ children }) => <routing.wrapper>{Inner ? <Inner>{children}</Inner> : children}</routing.wrapper>,
    });
}

type FakeResult = { status: string; data?: unknown; message?: string; errors?: Record<string, string[]> };
/** The fake API answers `{ status, data }` with its data, and anything else with the problem the API sends for its message. */
async function asAnswer(result: Promise<FakeResult> | FakeResult | undefined) {
    const answered = await result;
    if (!answered || answered.status === "success") return answered?.data;
    return answered.errors
        ? new ApiProblem(422, { detail: answered.message, code: "validation", errors: answered.errors })
        : new ApiProblem(400, { detail: answered.message });
}
let api = createTestApi();
const withApi = ({ children }: { children: ReactNode }) => (
    <api.wrapper>
        <TooltipProvider>{children}</TooltipProvider>
    </api.wrapper>
);

const link: ZeeliVaultLinkViewModel = {
    vaultOrganizationName: "Acme",
    vaultProjectName: "shop",
    vaultEnvironmentName: "production",
    autoDeploy: false,
    latestVersion: 7,
    lastCheckedAt: null,
    lastError: null,
    disconnectedAt: null,
};
const app = createTestApp({ id: "app-1", projectId: "project-1", environmentId: "env-1" });

function renderSelection(overrides: Partial<Parameters<typeof ZeeliVaultSelection>[0]> = {}) {
    return render(
        <ZeeliVaultSelection app={app} link={link} variableNames={["API_KEY"]} readonly={false} {...overrides} />,
        { wrapper: withApi },
    );
}
const received = () => screen.getByRole("list", { name: "Zeeli Vault variables this App receives" });

describe("ZeeliVaultSelection", () => {
    beforeEach(() => {
        api = createTestApi();
        api.answer(appContracts.listAppZeeliVaultKeys, ({ params }) => asAnswer(mocks.keys(params.appId)));
        api.answer(appContracts.saveAppZeeliVaultSelection, ({ params, body }) =>
            asAnswer(mocks.save(null, body, params.appId)),
        );
        mocks.keys.mockResolvedValue({ status: "success", data: ["API_KEY", "DATABASE_URL"] });
        vi.stubGlobal(
            "ResizeObserver",
            class {
                observe() {}
                unobserve() {}
                disconnect() {}
            },
        );
    });
    afterEach(() => {
        cleanup();
        vi.clearAllMocks();
        vi.unstubAllGlobals();
    });

    it("points to Environment settings when the Environment is not connected", () => {
        renderSelection({ link: null });
        expect(screen.getByText("Not linked")).toBeTruthy();
        expect(screen.getByText("Link Zeeli Vault in Environment settings")).toBeTruthy();
        expect(screen.getByRole("link", { name: "Environment settings" }).getAttribute("href")).toBe(
            "/project-1/env-1",
        );
        expect(mocks.keys).not.toHaveBeenCalled();
    });

    it("lists the keys the App receives and which App variables replace", async () => {
        renderSelection();
        expect(screen.getByText(/shop \/ production/)).toBeTruthy();
        expect(screen.getByRole("button", { name: "More information" })).toBeTruthy();
        expect(screen.getByText("Reading key names from Zeeli Vault…")).toBeTruthy();
        await waitFor(() => expect(within(received()).getByText("DATABASE_URL")).toBeTruthy());
        expect(mocks.keys).toHaveBeenCalledWith("app-1");
        expect(within(received()).getByText("API_KEY")).toBeTruthy();
        expect(within(received()).getAllByText("App variable wins")).toHaveLength(1);
    });

    it("picks keys, flags selected keys Vault lacks, and saves the selection", async () => {
        mocks.save.mockResolvedValue({ status: "success", data: { vaultSelection: "SELECTED", vaultKeys: ["GONE"] } });
        renderSelection({ app: { ...app, vaultSelection: "SELECTED", vaultKeys: ["GONE"] } });
        await waitFor(() => expect(screen.getByRole("checkbox", { name: "DATABASE_URL" })).toBeTruthy());
        expect(within(received()).getByText("Not in Vault")).toBeTruthy();

        fireEvent.click(screen.getByRole("checkbox", { name: "DATABASE_URL" }));
        expect(within(received()).getByText("DATABASE_URL")).toBeTruthy();
        fireEvent.click(screen.getByRole("checkbox", { name: "DATABASE_URL" }));
        expect(within(received()).queryByText("DATABASE_URL")).toBeNull();
        fireEvent.click(screen.getByRole("checkbox", { name: "DATABASE_URL" }));

        await act(async () => fireEvent.click(screen.getByRole("button", { name: /Save/ })));
        await waitFor(() =>
            expect(mocks.save).toHaveBeenCalledWith(
                null,
                { vaultSelection: "SELECTED", vaultKeys: ["GONE", "DATABASE_URL"] },
                "app-1",
            ),
        );
    });

    it("shows why key names could not be read, and when Vault removed the link", async () => {
        mocks.keys.mockResolvedValue({ status: "error", message: "Zeeli Vault could not be reached." });
        renderSelection({ link: { ...link, disconnectedAt: new Date() }, readonly: true });
        expect(await screen.findByText("Zeeli Vault could not be reached.")).toBeTruthy();
        expect(screen.getByText(/Zeeli Vault removed this link/).className).toContain("text-danger");
    });

    it("shows the link's last error in one red line", () => {
        renderSelection({ link: { ...link, lastError: "Zeeli Vault refused the token." } });
        expect(screen.getByText("Zeeli Vault refused the token.").className).toContain("text-danger");
    });

    it("chooses which keys the App receives side by side", async () => {
        renderSelection();
        await waitFor(() => expect(within(received()).getByText("DATABASE_URL")).toBeTruthy());
        const choices = within(screen.getByRole("radiogroup", { name: "Keys this App receives" }));
        expect(choices.getAllByRole("radio").map((radio) => radio.getAttribute("value"))).toEqual([
            "ALL",
            "SELECTED",
            "NONE",
        ]);
        fireEvent.click(choices.getByRole("radio", { name: "None" }));
        expect(screen.getByText("This App receives no Zeeli Vault variables.")).toBeTruthy();
        expect(screen.getByRole("button", { name: /Save/ })).toBeTruthy();
    });

    it("says when the App receives nothing", async () => {
        renderSelection({ app: { ...app, vaultSelection: "NONE" } });
        expect(await screen.findByText("This App receives no Zeeli Vault variables.")).toBeTruthy();
    });
});

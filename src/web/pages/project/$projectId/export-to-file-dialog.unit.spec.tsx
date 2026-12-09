import { act, render as baseRender, cleanup, fireEvent, screen, waitFor } from "@testing-library/react";
import type { ComponentType, ReactElement, ReactNode } from "react";
import { createTestApi } from "@/__tests__/api-test-client";
import { settingRoute } from "@/__tests__/app-settings-test.utils";
import { createTestRouter } from "@/__tests__/router-test.utils";
import { appContracts } from "@/shared/contracts/app";
import { ExportToFileDialog } from "./export-to-file-dialog";

let routing = createTestRouter();
/** Renders inside a test router, as links and navigation hooks need, around the spec's own wrapper if it gives one. */
function render(ui: ReactElement, options: { wrapper?: ComponentType<{ children: ReactNode }> } = {}) {
    routing = createTestRouter();
    const Inner = options.wrapper;
    return baseRender(ui, {
        wrapper: ({ children }) => <routing.wrapper>{Inner ? <Inner>{children}</Inner> : children}</routing.wrapper>,
    });
}

const mocks = vi.hoisted(() => ({ list: vi.fn(), exportFile: vi.fn(), toast: vi.fn(), close: vi.fn() }));
const INSTALLATION = "7d2c4b8e-1f3a-4c5d-9e6f-0a1b2c3d4e5f";
vi.mock("@/web/pages/project/stack/$stackId/file-proposal-toast", () => ({ toastFileProposal: mocks.toast }));

const installation = (id: string) => ({
    id,
    installationId: `9${id}`,
    accountLogin: "acme",
    accountType: "Organization",
    repositorySelection: "all",
    suspendedAt: null,
    removedAt: null,
});
const repository = (id: string, fullName: string) => ({
    id,
    name: fullName.split("/")[1],
    fullName,
    private: true,
    defaultBranch: "main",
    owner: "acme",
});

/** The fake routes answer `{ status, data }` or `{ status: "error", message }`. */
const show = (installations = [installation(INSTALLATION)]) => {
    const api = createTestApi();
    api.answer(appContracts.listProjectRepositories, ({ params, query, body }) =>
        settingRoute(() => mocks.list(params.projectId, query.installationId))({ body, params }),
    );
    api.answer(appContracts.exportEnvironmentToRepository, ({ params, body }) =>
        settingRoute(() => {
            const { environmentId, ...repository } = body as { environmentId: string };
            return mocks.exportFile(params.projectId, environmentId, repository);
        })({ body, params }),
    );
    return render(
        <ExportToFileDialog
            open
            onOpenChange={mocks.close}
            projectId="project-1"
            environment={{ id: "env-1", name: "Production" }}
            installations={installations}
        />,
        { wrapper: api.wrapper },
    );
};

beforeEach(() => {
    vi.stubGlobal(
        "ResizeObserver",
        class {
            observe() {}
            unobserve() {}
            disconnect() {}
        },
    );
    // Radix Select reads pointer capture and scrolls items into view, which jsdom lacks.
    Element.prototype.hasPointerCapture = () => false;
    Element.prototype.scrollIntoView = () => {};
});
afterEach(() => {
    cleanup();
    vi.clearAllMocks();
    vi.unstubAllGlobals();
});

it("lists every installation's repositories and opens a pull request that adds fastploy.yaml to the chosen one", async () => {
    mocks.list.mockResolvedValue({ status: "success", data: [repository("42", "acme/shop")] });
    const proposal = {
        status: "success",
        data: { kind: "pull-request", url: "https://github.com/acme/shop/pull/1", number: 1 },
    };
    mocks.exportFile.mockResolvedValue(proposal);
    show();
    expect(screen.getByText("Export to fastploy.yaml")).toBeTruthy();
    const submit = screen.getByRole("button", { name: "Open pull request" }) as HTMLButtonElement;
    expect(submit.disabled).toBe(true);
    fireEvent.click(await screen.findByRole("combobox"));
    fireEvent.click(await screen.findByRole("option", { name: "acme/shop" }));
    await act(async () => fireEvent.click(submit));
    expect(mocks.list).toHaveBeenCalledWith("project-1", INSTALLATION);
    expect(mocks.exportFile).toHaveBeenCalledWith("project-1", "env-1", {
        githubAppInstallationId: INSTALLATION,
        githubRepositoryId: "42",
    });
    expect(mocks.toast).toHaveBeenCalledWith(
        expect.objectContaining({ status: "success", data: proposal.data }),
        "Merging it adds fastploy.yaml to acme/shop.",
    );
    expect(mocks.close).toHaveBeenCalledWith(false);
});

it("stays open when the export fails", async () => {
    mocks.list.mockResolvedValue({ status: "success", data: [repository("42", "acme/shop")] });
    mocks.exportFile.mockResolvedValue({ status: "error", message: "No access." });
    show();
    fireEvent.click(await screen.findByRole("combobox"));
    fireEvent.click(await screen.findByRole("option", { name: "acme/shop" }));
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "Open pull request" })));
    expect(mocks.toast).toHaveBeenCalledWith(
        expect.objectContaining({ status: "error", message: "No access." }),
        expect.any(String),
    );
    expect(mocks.close).not.toHaveBeenCalled();
});

it("says when no repository is reachable", async () => {
    mocks.list.mockResolvedValue({ status: "error", message: "Suspended." });
    show();
    await waitFor(() => expect(screen.getByText("No repositories")).toBeTruthy());
});

it("renders nothing without an Environment to export", () => {
    const { container } = render(
        <ExportToFileDialog open onOpenChange={mocks.close} projectId="project-1" installations={[]} />,
    );
    expect(container.textContent).toBe("");
});

it("sends people without an active GitHub installation to Integrations", () => {
    show([{ ...installation("i2"), suspendedAt: new Date(0) as never }]);
    expect(screen.getByRole("link", { name: "Integrations" }).getAttribute("href")).toBe("/settings/integrations");
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(mocks.close).toHaveBeenCalledWith(false);
    expect(mocks.list).not.toHaveBeenCalled();
});

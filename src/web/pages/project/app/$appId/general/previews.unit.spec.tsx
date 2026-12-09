import { EditorView } from "@codemirror/view";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { createTestApi } from "@/__tests__/api-test-client";
import { settingRoute, settingsWrapper } from "@/__tests__/app-settings-test.utils";
import { createTestApp } from "@/__tests__/app-test.utils";
import { appContracts } from "@/shared/contracts/app";

const mocks = vi.hoisted(() => ({ savePreviews: vi.fn(), saveVariables: vi.fn(), saved: vi.fn() }));
vi.mock("../deploy-now", () => ({ deployNowAction: () => ({ label: "Deploy now", onClick: vi.fn() }) }));
vi.mock("sonner", () => ({ toast: { success: mocks.saved } }));

import Previews, { PreviewVariables } from "./previews";

const environments = [
    { id: "env-staging", name: "Staging" },
    { id: "env-preview", name: "Preview" },
];
const app = createTestApp({ sourceType: "GITHUB", gitBranch: "main", previewEnvironmentId: null });
const editable = { names: ["API_URL"], form: { variables: "API_URL=https://staging.example.com", revision: "r1" } };

let api = createTestApi();
beforeEach(() => {
    api = createTestApi();
    api.answer(appContracts.saveAppPreviews, settingRoute(mocks.savePreviews));
    api.answer(appContracts.saveAppPreviewVariables, settingRoute(mocks.saveVariables));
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

/** The code editor names itself after what it edits. */
const EDITOR_NAME = "Variables";

const renderPreviews = (previewEnvironmentId: string | null, environmentList = environments) =>
    render(<Previews app={{ ...app, previewEnvironmentId }} readonly={false} environments={environmentList} />, {
        wrapper: settingsWrapper(api),
    });

it("shows where previews run", () => {
    renderPreviews("env-preview");
    expect(screen.getByRole("switch", { name: "Pull request previews" }).getAttribute("data-state")).toBe("checked");
    expect(screen.getByText("Run in")).toBeTruthy();
    expect(screen.getByRole("combobox").textContent).toBe("Preview");
    expect(screen.queryByText(/Preview variables/)).toBeNull();
});

it("requires a Preview Environment to turn previews on", async () => {
    renderPreviews(null);
    expect(screen.queryByRole("combobox")).toBeNull();
    fireEvent.click(screen.getByRole("switch", { name: "Pull request previews" }));
    expect(screen.getByRole("combobox")).toBeTruthy();
    fireEvent.click(await screen.findByRole("button", { name: "Save changes" }));
    expect(await screen.findByText("Choose the Environment previews run in.")).toBeTruthy();
    expect(mocks.savePreviews).not.toHaveBeenCalled();
});

it("turns previews off", async () => {
    mocks.savePreviews.mockResolvedValue({ status: "success" });
    renderPreviews("env-staging");
    fireEvent.click(screen.getByRole("switch", { name: "Pull request previews" }));
    fireEvent.click(await screen.findByRole("button", { name: "Save changes" }));
    await waitFor(() =>
        expect(mocks.savePreviews).toHaveBeenCalledWith(
            { previewsEnabled: false, previewEnvironmentId: "env-staging" },
            app.id,
        ),
    );
    await waitFor(() => expect(mocks.saved).toHaveBeenCalledWith("Previews saved", expect.anything()));
});

it("cannot turn previews on without another Environment", () => {
    renderPreviews(null, []);
    expect(screen.getByText("Add another Environment to this Project first.")).toBeTruthy();
    expect(screen.getByRole("switch", { name: "Pull request previews" }).hasAttribute("disabled")).toBe(true);
});

it("saves Preview variables with the revision they were loaded at", async () => {
    mocks.saveVariables.mockResolvedValue({
        status: "success",
        data: { variables: "API_URL=https://preview.example.com", revision: "r2" },
    });
    const { container } = render(<PreviewVariables app={app} readonly={false} variables={editable} />, {
        wrapper: settingsWrapper(api),
    });
    fireEvent.click(screen.getByRole("button", { name: "Edit variables" }));
    const view = EditorView.findFromDOM(await screen.findByRole("textbox", { name: EDITOR_NAME }));
    if (!view) throw new Error("Editor did not mount");
    act(() =>
        view.dispatch({
            changes: { from: 0, to: view.state.doc.length, insert: "API_URL=https://preview.example.com" },
        }),
    );
    fireEvent.submit(container.querySelector("form") as HTMLFormElement);
    await waitFor(() => expect(mocks.saveVariables).toHaveBeenCalledTimes(1));
    expect(mocks.saveVariables).toHaveBeenCalledWith(
        { variables: "API_URL=https://preview.example.com", revision: "r1" },
        app.id,
    );
    await waitFor(() => expect(mocks.saved).toHaveBeenCalledWith("Preview variables saved", expect.anything()));
});

it("shows people who cannot change the App the names of its Preview variables only", async () => {
    render(<PreviewVariables app={app} readonly variables={{ names: ["API_URL"] }} />, {
        wrapper: settingsWrapper(api),
    });
    expect((await screen.findByRole("textbox", { name: EDITOR_NAME })).textContent).toBe("API_URL=••••••••");
    expect(screen.queryByRole("button", { name: "Edit variables" })).toBeNull();
});

it("keeps previews from people who cannot change the App", () => {
    render(<Previews app={app} readonly environments={environments} />, { wrapper: settingsWrapper(api) });
    expect(screen.getByRole("switch", { name: "Pull request previews" }).hasAttribute("disabled")).toBe(true);
});

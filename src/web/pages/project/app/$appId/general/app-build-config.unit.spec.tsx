import { render as baseRender, cleanup, fireEvent, screen, waitFor } from "@testing-library/react";
import type { ComponentType, ReactElement, ReactNode } from "react";
import { createTestApi } from "@/__tests__/api-test-client";
import { settingRoute, settingsWrapper } from "@/__tests__/app-settings-test.utils";
import { createTestApp } from "@/__tests__/app-test.utils";
import { renderManaged } from "@/__tests__/managed-file-test.utils";
import { createTestRouter } from "@/__tests__/router-test.utils";
import { appContracts } from "@/shared/contracts/app";
import GeneralAppBuildConfig from "./app-build-config";
import { buildArgsJson } from "./build-args-field.utils";

/** Wraps the spec's own wrapper in a test router, as links and navigation hooks need. */
function withRouting(Inner?: ComponentType<{ children: ReactNode }>) {
    const routing = createTestRouter();
    return ({ children }: { children: ReactNode }) => (
        <routing.wrapper>{Inner ? <Inner>{children}</Inner> : children}</routing.wrapper>
    );
}
function render(ui: ReactElement, options: { wrapper?: ComponentType<{ children: ReactNode }> } = {}) {
    return baseRender(ui, { wrapper: withRouting(options.wrapper) });
}

const saveAppBuildConfig = vi.fn();
let api = createTestApi();
beforeEach(() => {
    api = createTestApi();
    api.answer(appContracts.saveAppBuildConfig, settingRoute(saveAppBuildConfig));
});

beforeEach(() => {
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

const dockerfileApp = createTestApp({
    buildMethod: "DOCKERFILE",
    dockerBuildContext: "apps/web",
    dockerBuildArgs: '{"PRIVATE":"hidden"}',
});
const savedWith = (dockerBuildArgs: string) =>
    expect(saveAppBuildConfig).toHaveBeenCalledWith(expect.objectContaining({ dockerBuildArgs }), "demo-app");

it("hides saved arguments, marks what the file sets and saves new rows as the stored JSON", async () => {
    saveAppBuildConfig.mockResolvedValue({ status: "success" });
    renderManaged(<GeneralAppBuildConfig app={dockerfileApp} readonly={false} />, ["dockerBuildContext"], {
        wrapper: withRouting(settingsWrapper(api)),
    });
    expect(screen.getByLabelText(/^Build context/).hasAttribute("disabled")).toBe(false);
    expect(screen.getAllByLabelText("In fastploy.yaml")).toHaveLength(1);
    expect(screen.queryByText(/PRIVATE/)).toBeNull();
    expect(screen.getByText(/Not for secrets; mark a variable Used at build instead\./)).toBeTruthy();
    expect(screen.getByRole("link", { name: "Learn more" }).getAttribute("href")).toBe("/docs/builds");
    fireEvent.click(screen.getByRole("button", { name: "Add argument" }));
    fireEvent.change(screen.getByLabelText("Argument 1 name"), { target: { value: "NODE_ENV" } });
    fireEvent.change(screen.getByLabelText("Argument 1 value"), { target: { value: "production" } });
    fireEvent.click(await screen.findByRole("button", { name: "Save changes" }));
    await waitFor(() =>
        expect(saveAppBuildConfig).toHaveBeenCalledWith(
            {
                buildMethod: "DOCKERFILE",
                dockerfilePath: "./Dockerfile",
                rootDirectory: "",
                dockerBuildContext: "apps/web",
                dockerBuildTarget: "",
                dockerBuildArgs: '{"NODE_ENV":"production"}',
            },
            "demo-app",
        ),
    );
    // A save resets the rows, since saved arguments never come back to the browser.
    await waitFor(() => expect(screen.queryByLabelText("Argument 1 name")).toBeNull());
});

it("clears saved arguments on request", async () => {
    saveAppBuildConfig.mockResolvedValue({ status: "success" });
    render(<GeneralAppBuildConfig app={dockerfileApp} readonly={false} />, { wrapper: settingsWrapper(api) });
    fireEvent.click(screen.getByRole("button", { name: "Clear saved" }));
    expect(screen.getByText("Saved arguments are removed on save.")).toBeTruthy();
    fireEvent.click(await screen.findByRole("button", { name: "Save changes" }));
    await waitFor(() => savedWith("{}"));
});

it("shows expected save failures and keeps edits available for retry", async () => {
    saveAppBuildConfig.mockResolvedValue({ status: "error", message: "Compose manages this field." });
    render(<GeneralAppBuildConfig app={createTestApp({ buildMethod: "DOCKERFILE" })} readonly={false} />, {
        wrapper: settingsWrapper(api),
    });
    fireEvent.change(screen.getByLabelText("Target stage"), { target: { value: "production" } });
    fireEvent.click(await screen.findByRole("button", { name: "Save changes" }));
    expect(await screen.findByText("Compose manages this field.")).toBeTruthy();
    expect(screen.getByDisplayValue("production")).toBeTruthy();
});

it.each([
    [[], ""],
    [[{ name: " A ", value: "1" }], '{"A":"1"}'],
    // An unnamed row still counts, so the form stays dirty and validation names the problem.
    [[{ name: "", value: "" }], '{"":""}'],
])("stores rows %j as %s", (rows, json) => {
    expect(buildArgsJson(rows)).toBe(json);
});

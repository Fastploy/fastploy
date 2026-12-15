import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { createTestApi } from "@/__tests__/api-test-client";
import { FoldedSettings, settingRoute, settingsWrapper } from "@/__tests__/app-settings-test.utils";
import { createTestApp } from "@/__tests__/app-test.utils";
import { appContracts } from "@/shared/contracts/app";
import GitAutomation from "./git-automation";

const saveAppGitAutomation = vi.fn();
let api = createTestApi();
beforeEach(() => {
    api = createTestApi();
    api.answer(appContracts.saveAppGitAutomation, settingRoute(saveAppGitAutomation));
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
});

const githubApp = createTestApp({
    sourceType: "GITHUB",
    gitBranch: "main",
    githubRepositoryName: "shop",
    watchPaths: ["apps/web/**"],
});

const renderAutomation = (app: typeof githubApp, pushDeploySiblings = 0) =>
    render(<GitAutomation app={app} readonly={false} pushDeploySiblings={pushDeploySiblings} />, {
        wrapper: settingsWrapper(api),
    });

it("saves watch paths as one pattern per line", async () => {
    saveAppGitAutomation.mockResolvedValue({ status: "success" });
    renderAutomation(githubApp);
    expect(screen.getByRole("switch", { name: "Deploy on push to main" })).toBeTruthy();
    fireEvent.change(screen.getByLabelText("Watch paths"), { target: { value: "apps/web/**\npackages/ui" } });
    fireEvent.click(await screen.findByRole("button", { name: "Save changes" }));
    await waitFor(() =>
        expect(saveAppGitAutomation).toHaveBeenCalledWith(
            { autoDeploy: true, deployTrigger: "PUSH", watchPaths: "apps/web/**\npackages/ui" },
            "demo-app",
        ),
    );
});

it("hides the trigger and watch paths while auto-deploy is off", () => {
    renderAutomation({ ...githubApp, autoDeploy: false });
    expect(screen.queryByLabelText("Watch paths")).toBeNull();
    expect(screen.queryByText("Deploy when")).toBeNull();
    expect(screen.getByRole("switch", { name: "Deploy on push to main" })).toBeTruthy();
});

const renderFolded = (app: typeof githubApp) =>
    render(
        <FoldedSettings>
            <GitAutomation app={app} readonly={false} pushDeploySiblings={0} />
        </FoldedSettings>,
        { wrapper: settingsWrapper(api) },
    );

it("names tags in the switch when tags deploy, with the trigger shown", () => {
    renderFolded({ ...githubApp, deployTrigger: "TAG" });
    expect(screen.getByRole("switch", { name: "Deploy on new tags" })).toBeTruthy();
    expect(screen.queryByLabelText("Watch paths")).toBeNull();
    expect(screen.getByText("Deploy when")).toBeTruthy();
});

it("keeps the push-or-tag choice among the rare settings for an App that deploys on push", () => {
    const { unmount } = renderFolded(githubApp);
    expect(screen.queryByText("Deploy when")).toBeNull();
    unmount();
    renderAutomation(githubApp);
    expect(screen.getByText("Deploy when")).toBeTruthy();
});

it.each([
    [0, null],
    [1, "1 other App deploys from this branch."],
    [3, "3 other Apps deploy from this branch."],
])("counts %i other Apps one push deploys", (count, line) => {
    renderAutomation(githubApp, count);
    expect(screen.queryByText(/from this branch/)?.textContent ?? null).toBe(line);
});

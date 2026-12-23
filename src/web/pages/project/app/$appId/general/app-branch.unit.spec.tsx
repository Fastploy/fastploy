import { act, render as baseRender, cleanup, fireEvent, screen, waitFor } from "@testing-library/react";
import type { ReactElement } from "react";
import { createTestApi } from "@/__tests__/api-test-client";
import { settingRoute, settingsWrapper } from "@/__tests__/app-settings-test.utils";
import { createTestApp } from "@/__tests__/app-test.utils";
import { createTestRouter } from "@/__tests__/router-test.utils";
import { appContracts } from "@/shared/contracts/app";
import { Toaster } from "@/web/components/ui/sonner";
import GeneralAppBranch from "./app-branch";
import { branchNames } from "./app-branch.utils";

const saveAppBranch = vi.fn();
let api = createTestApi();

function render(ui: ReactElement) {
    const routing = createTestRouter();
    const Settings = settingsWrapper(api) as (props: { children: React.ReactNode }) => ReactElement;
    return baseRender(ui, {
        wrapper: ({ children }) => (
            <routing.wrapper>
                <Settings>
                    {children}
                    <Toaster />
                </Settings>
            </routing.wrapper>
        ),
    });
}

beforeEach(() => {
    api = createTestApi();
    api.answer(appContracts.saveAppBranch, settingRoute(saveAppBranch));
    api.answer(appContracts.listAppBranches, ["main", "feature/search"]);
    vi.stubGlobal(
        "ResizeObserver",
        class {
            observe() {}
            unobserve() {}
            disconnect() {}
        },
    );
    Element.prototype.scrollIntoView = vi.fn();
});
afterEach(() => {
    cleanup();
    vi.clearAllMocks();
    vi.unstubAllGlobals();
});

const app = createTestApp({ sourceType: "GITHUB", gitBranch: "main", rootDirectory: null, buildMethod: "AUTOMATIC" });

it("saves another branch and root directory as one setting, and offers to deploy them", async () => {
    saveAppBranch.mockResolvedValue({ status: "success" });
    render(<GeneralAppBranch app={app} readonly={false} />);

    fireEvent.click(screen.getByRole("button", { name: "Branch" }));
    fireEvent.click(await screen.findByRole("option", { name: "feature/search" }));
    fireEvent.change(screen.getByLabelText(/^Root directory/), { target: { value: "apps/web" } });
    fireEvent.click(await screen.findByRole("button", { name: "Save changes" }));

    await waitFor(() =>
        expect(saveAppBranch).toHaveBeenCalledWith({ gitBranch: "feature/search", rootDirectory: "apps/web" }, app.id),
    );
    expect(await screen.findByText("Branch saved")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Deploy now" })).toBeTruthy();
});

it("searches the repository's branches however few it has", async () => {
    render(<GeneralAppBranch app={app} readonly={false} />);

    fireEvent.click(screen.getByRole("button", { name: "Branch" }));
    await screen.findByRole("option", { name: "feature/search" });
    fireEvent.change(screen.getByPlaceholderText("Search branches…"), { target: { value: "feat" } });

    expect(screen.getAllByRole("option").map((option) => option.textContent)).toEqual(["feature/search"]);
    fireEvent.change(screen.getByPlaceholderText("Search branches…"), { target: { value: "release" } });
    expect(screen.getByText("No branch matches.")).toBeTruthy();
});

it("leaves the root directory to the Dockerfile path of a Dockerfile build", () => {
    render(<GeneralAppBranch app={{ ...app, buildMethod: "DOCKERFILE" }} readonly={false} />);
    expect(screen.queryByLabelText(/^Root directory/)).toBeNull();
});

it("puts the App's own branch first while the repository's list lacks it", () => {
    expect(branchNames("main", undefined)).toEqual(["main"]);
    expect(branchNames("old", ["main"])).toEqual(["old", "main"]);
    expect(branchNames("main", ["dev", "main"])).toEqual(["dev", "main"]);
});

it("says Branch once, as the card's title, and still names the field for assistive technology", () => {
    render(<GeneralAppBranch app={app} readonly={false} />);
    const shown = screen.getAllByText("Branch").filter((element) => !element.classList.contains("sr-only"));
    expect(shown).toHaveLength(1);
    expect(screen.getByLabelText("Branch").textContent).toBe("main");
});

it("keeps the branches while the App is read again, and lists another repository's", async () => {
    const listed = vi.fn().mockReturnValue(["main"]);
    api.answer(appContracts.listAppBranches, listed);
    const view = render(<GeneralAppBranch app={app} readonly={false} />);
    await waitFor(() => expect(listed).toHaveBeenCalledOnce());
    await act(async () => api.queryClient.invalidateQueries({ queryKey: ["app", "apps", app.id] }));
    expect(listed).toHaveBeenCalledOnce();

    view.rerender(<GeneralAppBranch app={{ ...app, githubRepositoryId: "42" }} readonly={false} />);
    await waitFor(() => expect(listed).toHaveBeenCalledTimes(2));
});

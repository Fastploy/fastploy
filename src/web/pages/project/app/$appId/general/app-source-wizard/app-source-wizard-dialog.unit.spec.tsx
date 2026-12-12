import { act, render as baseRender, cleanup, fireEvent, screen, waitFor } from "@testing-library/react";
import type { ComponentType, ReactElement, ReactNode } from "react";
import { createTestApi } from "@/__tests__/api-test-client";
import { settingRoute } from "@/__tests__/app-settings-test.utils";
import { createTestApp } from "@/__tests__/app-test.utils";
import { answerImageLookups } from "@/__tests__/image-lookups.utils";
import { createTestRouter } from "@/__tests__/router-test.utils";
import { appContracts } from "@/shared/contracts/app";
import type { AppExtendedModel } from "@/shared/model/app-extended.model";
import { Dialog, DialogContent } from "@/web/components/ui/dialog";

const mocks = vi.hoisted(() => ({
    branches: vi.fn(),
    detect: vi.fn(),
    sourceSave: vi.fn(),
    save: vi.fn(),
}));
vi.mock("./use-source-save", () => ({
    useSourceSave: (options: unknown) => {
        mocks.sourceSave(options);
        return { pendingSaveAction: null, save: mocks.save };
    },
}));
vi.mock("./use-git-ssh-key", () => ({
    useGitSshKey: () => ({ publicKey: undefined, isEnsuringKey: false, regenerateKey: vi.fn() }),
}));
vi.mock("./variables-step", () => ({
    VariablesStep: ({ value, onChange }: { value: string; onChange: (value: string) => void }) => (
        <textarea aria-label="Variables" value={value} onChange={(event) => onChange(event.target.value)} />
    ),
}));

import { AppSourceWizardDialog } from "./app-source-wizard-dialog";

let routing = createTestRouter();
/** Renders inside a test router, as links and navigation hooks need, around the spec's own wrapper if it gives one. */
function render(ui: ReactElement, options: { wrapper?: ComponentType<{ children: ReactNode }> } = {}) {
    routing = createTestRouter();
    const Inner = options.wrapper;
    return baseRender(ui, {
        wrapper: ({ children }) => <routing.wrapper>{Inner ? <Inner>{children}</Inner> : children}</routing.wrapper>,
    });
}

const title = () =>
    document.getElementById(screen.getByRole("dialog").getAttribute("aria-labelledby") ?? "")?.textContent;
const continueButton = () => screen.getByRole("button", { name: "Continue" }) as HTMLButtonElement;
const type = (label: string, value: string) => fireEvent.change(screen.getByLabelText(label), { target: { value } });
const lastSource = () => mocks.sourceSave.mock.calls.at(-1)?.[0];

/**
 * The image is inspected once typing pauses for 400 ms. Tests that wait for the inspection run on fake timers and
 * move past the pause instead of waiting for it.
 */
const fakeTimers = () => vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
async function settle() {
    await act(async () => {
        await vi.advanceTimersByTimeAsync(400);
    });
}

function renderWizard(app: AppExtendedModel) {
    const api = createTestApi();
    // The lookups answer as the fakes say: the branches, and the Dockerfile path found, "" for none.
    api.answer(
        appContracts.listAppGitBranches,
        settingRoute((body, appId) => mocks.branches(appId, body)),
    );
    api.answer(
        appContracts.detectAppDockerfile,
        settingRoute(async (body, appId) => {
            const found = await mocks.detect(appId, body);
            return found?.status === "success" ? { ...found, data: { dockerfilePath: found.data || null } } : found;
        }),
    );
    answerImageLookups(api, {
        inspect: async () => ({
            status: "success",
            data: { connection: null, ports: [80], problem: null, message: null },
        }),
    });
    render(
        <Dialog open>
            <DialogContent>
                <AppSourceWizardDialog
                    app={app}
                    registryConnections={[]}
                    gitConnections={[]}
                    githubInstallations={[]}
                    variables={{ variables: "", revision: "r0" }}
                />
            </DialogContent>
        </Dialog>,
        { wrapper: api.wrapper },
    );
}

beforeAll(() => {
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
    vi.useRealTimers();
});

it("changes the image of a configured container App and saves it without variables", async () => {
    fakeTimers();
    renderWizard(createTestApp({ sourceType: "CONTAINER", containerImageSource: "nginx:1" }));
    expect(title()).toBe("Where does this App come from?");
    expect(screen.getByText("Fastploy builds or runs the App from this source.")).toBeTruthy();
    fireEvent.click(continueButton());
    expect(title()).toBe("Choose a container image");
    type("Image name", "");
    expect(continueButton().disabled).toBe(true);
    expect(screen.queryByText("Registry username")).toBeNull();
    type("Image name", "nginx:2");
    await settle();
    expect(screen.getByText("Pulled without credentials. It exposes port 80.")).toBeTruthy();
    // Saving needs no more inspection, and waits on real time.
    vi.useRealTimers();
    expect(screen.queryByText("Registry username")).toBeNull();
    fireEvent.click(continueButton());
    expect(title()).toBe("Review Container image source");
    expect(screen.getByText("Save only to configure the App first, or save and deploy it now.")).toBeTruthy();
    expect(screen.queryByText("Variables")).toBeNull();
    expect(lastSource()).toMatchObject({ source: { containerImageSource: "nginx:2" }, variables: undefined });
    fireEvent.click(screen.getByRole("button", { name: "Save only" }));
    await waitFor(() => expect(mocks.save).toHaveBeenCalledWith(false));
    fireEvent.click(screen.getByRole("button", { name: "Back" }));
    expect(title()).toBe("Choose a container image");
});

it("sets up a new Git HTTPS App through branch, Dockerfile detection and variables", async () => {
    mocks.branches.mockResolvedValue({ status: "success", data: ["main", "dev"] });
    mocks.detect.mockResolvedValue({ status: "success", data: "./api/Dockerfile" });
    renderWizard(createTestApp({ sourceType: "GIT" }));
    fireEvent.click(continueButton());
    expect(title()).toBe("Connect a Git HTTPS repository");
    expect(continueButton().disabled).toBe(true);
    type("Git URL", "https://git.example.com/team/repo.git");
    expect(screen.getByText("Git username")).toBeTruthy();
    fireEvent.click(continueButton());

    expect(await screen.findByText("Choose a branch")).toBeTruthy();
    expect(mocks.branches).toHaveBeenCalledWith("demo-app", {
        sourceType: "GIT",
        gitUrl: "https://git.example.com/team/repo.git",
        gitUsername: "",
        gitToken: "",
        gitConnectionId: "",
    });
    expect(screen.queryByRole("button", { name: "Continue" })).toBeNull();
    fireEvent.click(screen.getByText("dev"));

    expect(title()).toBe("Choose how to build");
    fireEvent.click(screen.getByRole("button", { name: /Builds with a Dockerfile/ }));
    await waitFor(() =>
        expect((screen.getByLabelText("Dockerfile path") as HTMLInputElement).value).toBe("./api/Dockerfile"),
    );
    expect(mocks.detect).toHaveBeenCalledWith("demo-app", expect.objectContaining({ gitBranch: "dev" }));
    fireEvent.click(screen.getByRole("button", { name: /Builds with a Dockerfile/ }));
    expect(mocks.detect).toHaveBeenCalledTimes(1);
    fireEvent.click(continueButton());

    expect(title()).toBe("Add variables");
    expect(screen.getByText("Set them now so the first deploy starts with them.")).toBeTruthy();
    type("Variables", "API_URL=https://api.example.com");
    fireEvent.click(continueButton());
    expect(title()).toBe("Review Git HTTPS source");
    expect(screen.getByText("1 variable")).toBeTruthy();
    expect(lastSource()).toMatchObject({
        source: { gitBranch: "dev", buildMethod: "DOCKERFILE", dockerfilePath: "./api/Dockerfile" },
        variables: { variables: "API_URL=https://api.example.com", revision: "r0" },
    });
});

it("stays on the repository step when branches cannot be loaded", async () => {
    mocks.branches.mockResolvedValue({ status: "error", message: "Repository not found" });
    renderWizard(createTestApp({ sourceType: "GIT" }));
    fireEvent.click(continueButton());
    type("Git URL", "https://git.example.com/team/missing.git");
    fireEvent.click(continueButton());
    expect(await screen.findByText("Repository not found")).toBeTruthy();
    expect(title()).toBe("Connect a Git HTTPS repository");
    type("Git URL", "https://git.example.com/team/repo.git");
    expect(screen.queryByText("Repository not found")).toBeNull();
});

it("clears a saved branch the repository no longer has, and says when the new one has no Dockerfile", async () => {
    mocks.branches.mockResolvedValue({ status: "success", data: ["main"] });
    mocks.detect.mockResolvedValue({ status: "success", data: "" });
    renderWizard(
        createTestApp({ sourceType: "GIT", gitUrl: "https://git.example.com/team/repo.git", gitBranch: "old" }),
    );
    fireEvent.click(continueButton());
    fireEvent.click(continueButton());
    expect(await screen.findByText("Choose a branch")).toBeTruthy();
    expect(lastSource().source.gitBranch).toBe("");
    fireEvent.click(screen.getByText("main"));
    fireEvent.click(screen.getByRole("button", { name: /Builds with a Dockerfile/ }));
    await waitFor(() => expect(mocks.detect).toHaveBeenCalled());
    expect((screen.getByLabelText("Dockerfile path") as HTMLInputElement).value).toBe("./Dockerfile");
    expect(await screen.findByText("main has no Dockerfile. Enter its path, or use Automatic build.")).toBeTruthy();
    fireEvent.click(continueButton());
    expect(title()).toBe("Review Git HTTPS source");
});

it("switches source types and keeps Git sources to application workloads", () => {
    renderWizard(createTestApp({ sourceType: "CONTAINER" }));
    fireEvent.click(screen.getByRole("button", { name: /Git SSH/ }));
    fireEvent.click(continueButton());
    expect(title()).toBe("Connect a Git SSH repository");
    type("Git SSH URL", "git@github.com:team/repo.git");
    expect(continueButton().disabled).toBe(true);
    fireEvent.click(screen.getByRole("button", { name: "Back" }));
    fireEvent.click(screen.getByRole("button", { name: /GitHub/ }));
    fireEvent.click(continueButton());
    expect(title()).toBe("Choose a GitHub repository");
    expect(lastSource().source).toMatchObject({ sourceType: "GITHUB", gitUrl: "" });
    cleanup();

    renderWizard(createTestApp({ appType: "POSTGRES", sourceType: "GIT" }));
    expect((screen.getByRole("button", { name: /Git HTTPS/ }) as HTMLButtonElement).disabled).toBe(true);
    expect(screen.getByRole("button", { name: /Container image/ }).getAttribute("aria-pressed")).toBe("true");
});

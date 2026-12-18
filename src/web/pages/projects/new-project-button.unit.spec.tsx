import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { createTestApi, testMe } from "@/__tests__/api-test-client";
import { createTestRouter } from "@/__tests__/router-test.utils";
import { appContracts } from "@/shared/contracts/app";
import { NewProjectButton } from "./new-project-button";

let api: ReturnType<typeof createTestApi>;

beforeEach(() => {
    vi.stubGlobal(
        "ResizeObserver",
        class {
            observe() {}
            unobserve() {}
            disconnect() {}
        },
    );
    Element.prototype.scrollIntoView = vi.fn();
    api = createTestApi();
    api.answer(appContracts.getMe, testMe());
    api.answer(appContracts.listProjects, { projects: [], computes: [{ id: "c1", name: "Main" }] });
    api.answer(appContracts.getNewProjectMenu, { githubInstallations: [], templates: [] });
});

afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
});

function renderButton(url: string) {
    const routing = createTestRouter(url);
    render(
        <routing.wrapper>
            <api.wrapper>
                <NewProjectButton />
            </api.wrapper>
        </routing.wrapper>,
    );
    return routing;
}

const madeProjects = () => api.calls.filter(({ contract }) => contract === appContracts.createProject);

describe("NewProjectButton", () => {
    it("opens on its fastploy.yaml page from a ?new=file link, and drops the link when dismissed", async () => {
        const routing = renderButton("/projects?new=file&tab=x");
        const menu = await screen.findByRole("dialog", { name: "New Project" });
        expect(screen.getByRole("button", { name: "fastploy.yaml" })).toBeTruthy();
        expect(screen.getByRole("combobox").getAttribute("placeholder")).toBe("Search repositories…");
        // Escape leaves the page first, then the menu.
        fireEvent.keyDown(menu, { key: "Escape" });
        fireEvent.keyDown(screen.getByRole("dialog", { name: "New Project" }), { key: "Escape" });
        await waitFor(() => expect(routing.path()).toBe("/projects?tab=x"));
    });

    it("opens on Import Compose from a ?new=compose link without importing, which would make a Project", async () => {
        renderButton("/projects?new=compose");
        await screen.findByRole("dialog", { name: "New Project" });
        expect((screen.getByRole("combobox") as HTMLInputElement).value).toBe("Import Compose");
        const compose = screen.getByRole("option", { name: /^Import Compose/ });
        await waitFor(() => expect(compose.getAttribute("aria-selected")).toBe("true"));
        expect(screen.getAllByRole("option")[0]).toBe(compose);
        expect(madeProjects()).toEqual([]);
    });

    it("opens on its first page from a ?new=project link", async () => {
        renderButton("/projects?new=project");
        await screen.findByRole("dialog", { name: "New Project" });
        expect((screen.getByRole("combobox") as HTMLInputElement).value).toBe("");
        expect(screen.getByRole("option", { name: /^GitHub Repository/ })).toBeTruthy();
    });
});

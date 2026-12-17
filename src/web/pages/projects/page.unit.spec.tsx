import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { createTestApi, testMe } from "@/__tests__/api-test-client";
import { createTestRouter } from "@/__tests__/router-test.utils";
import { ApiProblem } from "@/shared/api/problem";
import { appContracts } from "@/shared/contracts/app";
import { TooltipProvider } from "@/web/components/ui/tooltip";
import ProjectsPage from "./page";

const project = (id: string, name: string, deletion: object | null = null) => ({
    id,
    name,
    organizationId: "org-1",
    createdAt: new Date(0),
    updatedAt: new Date(0),
    deletionRequestedAt: deletion ? new Date(0) : null,
    apps: [],
    canvasPreview: { environmentId: null, connections: [] },
    environments: [],
    deletion,
    holdsData: false,
});

beforeEach(() => {
    vi.stubGlobal(
        "matchMedia",
        vi.fn(() => ({ matches: false, addEventListener: vi.fn(), removeEventListener: vi.fn() })),
    );
});

afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
});

describe("Projects page", () => {
    it("loads in the view the list opens in", () => {
        document.cookie = "fp-projects-view=list; path=/";
        const api = createTestApi();
        api.answer(appContracts.getMe, testMe());
        api.answer(appContracts.listProjects, () => new Promise(() => {}));
        const routing = createTestRouter("/projects");
        render(
            <routing.wrapper>
                <api.wrapper>
                    <TooltipProvider>
                        <ProjectsPage />
                    </TooltipProvider>
                </api.wrapper>
            </routing.wrapper>,
        );
        const loading = screen.getByRole("status", { name: "Loading page" });
        expect(loading.querySelector(".proj-grid")?.className).toContain("as-list");
        expect(loading.querySelectorAll(".proj-card.as-row")).toHaveLength(3);
        document.cookie = "fp-projects-view=; max-age=0; path=/";
    });

    it("lists the Projects from the API, with New Project for admins", async () => {
        const api = createTestApi();
        api.answer(appContracts.getMe, testMe());
        api.answer(appContracts.listProjects, {
            projects: [project("p1", "Shop")],
            computes: [{ id: "c1", name: "Main" }],
        });
        api.answer(appContracts.getNewProjectMenu, { githubInstallations: [], templates: [] });
        const routing = createTestRouter("/projects");
        render(
            <routing.wrapper>
                <api.wrapper>
                    <TooltipProvider>
                        <ProjectsPage />
                    </TooltipProvider>
                </api.wrapper>
            </routing.wrapper>,
        );
        expect(await screen.findByRole("link", { name: "Open Shop" })).toBeTruthy();
        await waitFor(() => expect(screen.getAllByRole("button", { name: /New Project/ })).toHaveLength(1));
    });

    it("reads the list again while a deletion runs, until the Project is gone", async () => {
        const api = createTestApi();
        api.answer(appContracts.getMe, testMe({ admin: false }));
        const deleting = { total: 1, deleted: 0, error: null, stopped: false, lastBackupFailed: false };
        const answers = [[project("p1", "Lab", deleting)], []];
        api.answer(appContracts.listProjects, () => ({
            projects: answers.shift() ?? [],
            computes: [],
        }));
        const routing = createTestRouter("/projects");
        render(
            <routing.wrapper>
                <api.wrapper>
                    <TooltipProvider>
                        <ProjectsPage />
                    </TooltipProvider>
                </api.wrapper>
            </routing.wrapper>,
        );
        expect(await screen.findByText("Lab")).toBeTruthy();
        expect(screen.queryByRole("button", { name: /New Project/ })).toBeNull();
        await waitFor(() => expect(screen.getByText("No Projects yet")).toBeTruthy(), { timeout: 4_000 });
    }, 10_000);

    it("opens New Project from the URL, even with no Projects yet, and clears the URL on close", async () => {
        vi.stubGlobal(
            "ResizeObserver",
            class {
                observe() {}
                unobserve() {}
                disconnect() {}
            },
        );
        Element.prototype.scrollIntoView = vi.fn();
        const api = createTestApi();
        api.answer(appContracts.getMe, testMe());
        api.answer(appContracts.listProjects, { projects: [], computes: [{ id: "c1", name: "Main" }] });
        api.answer(appContracts.getNewProjectMenu, { githubInstallations: [], templates: [] });
        const routing = createTestRouter("/projects?new=project&tab=x");
        render(
            <routing.wrapper>
                <api.wrapper>
                    <TooltipProvider>
                        <ProjectsPage />
                    </TooltipProvider>
                </api.wrapper>
            </routing.wrapper>,
        );
        const menu = await screen.findByRole("dialog", { name: "New Project" });
        fireEvent.keyDown(menu, { key: "Escape" });
        await waitFor(() => expect(routing.path()).toBe("/projects?tab=x"));
    });

    it("reads what New Project offers only once it opens, and says so in the menu when that fails", async () => {
        vi.stubGlobal(
            "ResizeObserver",
            class {
                observe() {}
                unobserve() {}
                disconnect() {}
            },
        );
        Element.prototype.scrollIntoView = vi.fn();
        const api = createTestApi();
        api.answer(appContracts.getMe, testMe());
        api.answer(appContracts.listProjects, {
            projects: [project("p1", "Shop")],
            computes: [{ id: "c1", name: "Main" }],
        });
        api.answer(appContracts.getNewProjectMenu, new ApiProblem(400, { detail: "GitHub did not answer." }));
        const routing = createTestRouter("/projects");
        render(
            <routing.wrapper>
                <api.wrapper>
                    <TooltipProvider>
                        <ProjectsPage />
                    </TooltipProvider>
                </api.wrapper>
            </routing.wrapper>,
        );
        const newProject = await screen.findByRole("button", { name: "New Project" });
        expect(api.calls.filter(({ contract }) => contract === appContracts.getNewProjectMenu)).toHaveLength(0);
        fireEvent.click(newProject);
        expect((await screen.findByRole("alert")).textContent).toContain("GitHub did not answer.");
        expect(screen.getByRole("option", { name: /Empty App/ })).toBeTruthy();
    });

    it("keeps New Project open while the first Project appears, and removes that Project when its App fails", async () => {
        vi.stubGlobal(
            "ResizeObserver",
            class {
                observe() {}
                unobserve() {}
                disconnect() {}
            },
        );
        Element.prototype.scrollIntoView = vi.fn();
        const api = createTestApi();
        api.answer(appContracts.getMe, testMe());
        let created = false;
        // The App fails only once the list was read again with the Project in it, as the live update does.
        const { promise: listedAgain, resolve: listed } = Promise.withResolvers<void>();
        api.answer(appContracts.listProjects, () => {
            if (created) listed();
            return { projects: created ? [project("p1", "New Project")] : [], computes: [{ id: "c1", name: "Main" }] };
        });
        api.answer(appContracts.getNewProjectMenu, { githubInstallations: [], templates: [] });
        api.answer(appContracts.createProject, () => {
            created = true;
            return { id: "p1", name: "New Project", environmentId: "e1" };
        });
        api.answer(appContracts.createAppFromQuickSource, async () => {
            await listedAgain;
            return new ApiProblem(400, { detail: "The Compute is full." });
        });
        api.answer(appContracts.discardNewProject, () => {
            created = false;
            return undefined;
        });
        const routing = createTestRouter("/projects");
        render(
            <routing.wrapper>
                <api.wrapper>
                    <TooltipProvider>
                        <ProjectsPage />
                    </TooltipProvider>
                </api.wrapper>
            </routing.wrapper>,
        );
        expect(await screen.findByText("No Projects yet")).toBeTruthy();
        fireEvent.click(screen.getAllByRole("button", { name: "New Project" })[0] as HTMLElement);
        await act(async () => fireEvent.click(await screen.findByRole("option", { name: /Empty App/ })));

        const sent = (contract: object) => api.calls.filter((call) => call.contract === contract);
        await waitFor(() => expect(sent(appContracts.discardNewProject)).toHaveLength(1));
        expect(sent(appContracts.discardNewProject)[0]?.body).toEqual({ projectId: "p1" });
        expect(screen.getByRole("dialog", { name: "New Project" })).toBeTruthy();
        expect(screen.getByRole("option", { name: /Empty App/ })).toBeTruthy();

        // Trying again starts afresh: a Project of its own, not the one removed.
        await act(async () => fireEvent.click(screen.getByRole("option", { name: /Empty App/ })));
        await waitFor(() => expect(sent(appContracts.createProject)).toHaveLength(2));
    });
});

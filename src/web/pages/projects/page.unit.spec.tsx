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
        api.answer(appContracts.listProjectNames, { projects: [], computes: [{ id: "c1", name: "Main" }] });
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
        const deleting = { total: 1, deleted: 0, error: null, stopped: false };
        const answers = [[project("p1", "Lab", deleting)], []];
        api.answer(appContracts.listProjects, () => ({
            projects: answers.shift() ?? [],
            computes: [],
        }));
        api.answer(appContracts.listProjectNames, { projects: [], computes: [] });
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
        const api = createTestApi();
        api.answer(appContracts.getMe, testMe());
        api.answer(appContracts.listProjects, { projects: [], computes: [{ id: "c1", name: "Main" }] });
        api.answer(appContracts.listProjectNames, { projects: [], computes: [{ id: "c1", name: "Main" }] });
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
        const dialog = await screen.findByRole("dialog", { name: "New Project" });
        fireEvent.keyDown(dialog, { key: "Escape" });
        await waitFor(() => expect(routing.path()).toBe("/projects?tab=x"));
    });

    it("keeps the Projects listed when a later read fails", async () => {
        const api = createTestApi();
        api.answer(appContracts.getMe, testMe());
        api.answer(appContracts.listProjects, { projects: [project("p1", "Shop")], computes: [] });
        api.answer(appContracts.listProjectNames, { projects: [], computes: [] });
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
        api.answer(appContracts.listProjects, new ApiProblem(401, {}));
        await act(async () => api.queryClient.invalidateQueries());
        expect(screen.getByRole("link", { name: "Open Shop" })).toBeTruthy();
        expect(screen.queryByRole("alert")).toBeNull();
    });
});

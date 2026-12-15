import { cleanup, render, screen, waitFor } from "@testing-library/react";
import { createTestApi, testMe } from "@/__tests__/api-test-client";
import { createTestRouter } from "@/__tests__/router-test.utils";
import { appContracts } from "@/shared/contracts/app";
import ProjectsPage from "./page";

vi.mock("@/web/components/custom/project-status-indicator", () => ({
    default: () => null,
    useProjectAppCount: (_projectId: string, appCount: number) => appCount,
}));

const project = (id: string, name: string, deletion: object | null = null) => ({
    id,
    name,
    organizationId: "org-1",
    createdAt: new Date(0),
    updatedAt: new Date(0),
    deletionRequestedAt: deletion ? new Date(0) : null,
    apps: [],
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
                    <ProjectsPage />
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
                    <ProjectsPage />
                </api.wrapper>
            </routing.wrapper>,
        );
        expect(await screen.findByText("Lab")).toBeTruthy();
        expect(screen.queryByRole("button", { name: /New Project/ })).toBeNull();
        await waitFor(() => expect(screen.getByText("No Projects yet")).toBeTruthy(), { timeout: 4_000 });
    }, 10_000);
});

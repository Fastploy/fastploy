import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { createTestApi } from "@/__tests__/api-test-client";
import { createTestRouter } from "@/__tests__/router-test.utils";
import { ApiProblem } from "@/shared/api/problem";
import { appContracts } from "@/shared/contracts/app";
import type { ProjectCardApp, ProjectSummary as ProjectSummaryModel } from "@/shared/contracts/app/projects";
import type { AppLiveStatusModel } from "@/shared/model/app-live-status.model";
import type { ProjectDeletionModel } from "@/shared/model/project-extended.model";
import { TooltipProvider } from "@/web/components/ui/tooltip";
import { liveAppOf, projectApps } from "./projects.utils";
import ProjectsList from "./projects-list";

const mocks = vi.hoisted(() => ({
    search: new URLSearchParams(),
    toastSuccess: vi.fn(),
    toastError: vi.fn(),
}));
vi.mock("@/web/lib/utils/toast.utils", () => ({
    Toast: { fromMutation: (run: () => Promise<unknown>) => run().catch(() => undefined) },
}));
vi.mock("sonner", () => ({ toast: { success: mocks.toastSuccess, error: mocks.toastError } }));
type EnvironmentFixture = { id: string; name: string; protected: boolean; deployedAt?: Date | null };
/** An App as the list reads it: a private App with the App glyph and no Deployment, unless the test says. */
const cardApp = (id: string, more: Partial<ProjectCardApp> = {}): ProjectCardApp => ({
    id,
    environmentId: "prod",
    appType: "APP",
    iconSource: null,
    public: false,
    lastDeployment: null,
    ...more,
});

/** The server says a Project holds data once one of its Environments did (and it has Apps, as these all do). */
const project = (id: string, name: string, environments: EnvironmentFixture[] = []) =>
    ({
        id,
        name,
        apps: [cardApp(`${id}-app`)],
        canvasPreview: { environmentId: environments[0]?.id ?? null, connections: [] },
        environments,
        holdsData: environments.some((environment) => environment.deployedAt !== null),
        createdAt: new Date(0),
    }) as unknown as ProjectSummaryModel;

const deletingProject = (deletion: ProjectDeletionModel) =>
    ({ ...project("p1", "Lab"), deletionRequestedAt: new Date(0), deletion }) as ProjectSummaryModel;

let reducedMotion = false;
let api: ReturnType<typeof createTestApi>;
let routing = createTestRouter();

const ONE_COMPUTE = [{ id: "c1", name: "Main" }];

/** The live statuses the cards read, one per App; none until a test sets them, as while they load. */
let statuses: AppLiveStatusModel[] | undefined;
const appsOf = (item: ProjectSummaryModel) => projectApps(item, statuses?.map(liveAppOf));

function table(data: ProjectSummaryModel[], isAdmin = true, computes = ONE_COMPUTE) {
    return (
        <routing.wrapper>
            <api.wrapper>
                <TooltipProvider>
                    <ProjectsList data={data} apps={appsOf} isAdmin={isAdmin} computes={computes} />
                </TooltipProvider>
            </api.wrapper>
        </routing.wrapper>
    );
}

const renderTable = (data: ProjectSummaryModel[], isAdmin = true, computes = ONE_COMPUTE) => {
    routing = createTestRouter(`/projects?${mocks.search}`);
    return render(table(data, isAdmin, computes));
};

const live = (appId: string, projectId: string, environmentId: string, more: Partial<AppLiveStatusModel> = {}) =>
    ({
        appId,
        appName: appId,
        projectId,
        projectName: projectId,
        environmentId,
        deploymentStatus: "DEPLOYED",
        hasDeployment: true,
        readyReplicas: 1,
        ...more,
    }) as AppLiveStatusModel;
const callsOf = (contract: (typeof appContracts)[keyof typeof appContracts]) =>
    api.calls.filter((call) => call.contract === contract);

function openMenu(name: string) {
    fireEvent.keyDown(screen.getByRole("button", { name: `Open ${name} menu` }), { key: "ArrowDown" });
}

beforeEach(() => {
    mocks.search = new URLSearchParams();
    statuses = undefined;
    document.cookie = "fp-projects-view=; max-age=0; path=/";
    api = createTestApi();
    api.answer(appContracts.listProjects, {
        projects: [],
        computes: [{ id: "c1", name: "Main" }],
    });
    api.answer(appContracts.getNewProjectMenu, { githubInstallations: [], templates: [] });
    reducedMotion = false;
    vi.stubGlobal(
        "matchMedia",
        vi.fn((query: string) => ({
            matches: query === "(prefers-reduced-motion: reduce)" && reducedMotion,
            addEventListener: vi.fn(),
            removeEventListener: vi.fn(),
        })),
    );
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
    vi.useRealTimers();
    vi.restoreAllMocks();
    vi.clearAllMocks();
    vi.unstubAllGlobals();
});

describe("ProjectsTable", () => {
    it("shows each Project as a card that opens it, with its counts, cells and menu", () => {
        renderTable([project("shop", "shop", [{ id: "e", name: "Prod", protected: false }])]);
        expect(screen.getByText("1 App · 1 Environment")).toBeTruthy();
        expect(screen.getByRole("link", { name: "Open shop" }).getAttribute("href")).toBe("/shop");
        expect(screen.getByRole("button", { name: "Open shop menu" })).toBeTruthy();
        // Before the live statuses load, each App is a plain cell still being checked, named nowhere.
        expect(screen.getByText("Checking status…")).toBeTruthy();
        expect(screen.queryByRole("list", { name: "Apps" })).toBeNull();
        expect(screen.getByRole("article", { name: "shop" }).querySelectorAll(".cell.checking")).toHaveLength(1);
    });

    it("draws each App's live state, the last deploy and how many failed", () => {
        const startedAt = new Date(Date.now() - 26 * 60_000).toISOString();
        statuses = [
            live("web", "shop", "prod", { deploymentStartedAt: startedAt }),
            live("api", "shop", "prod", {
                deploymentStatus: "ERROR",
                errorMessage: "Build failed: 2 tests\nstack",
                deploymentStartedAt: new Date(Date.now() - 60 * 60_000).toISOString(),
            }),
            live("db", "shop", "prod", { deploymentStatus: "ERROR", readyReplicas: 0 }),
        ];
        const shop = {
            ...project("shop", "Shop", [{ id: "prod", name: "Production", protected: false }]),
            apps: [cardApp("web"), cardApp("api"), cardApp("db")],
        };
        renderTable([shop]);
        expect(screen.getByText("3 Apps · 1 Environment")).toBeTruthy();
        expect(screen.getByRole("link", { name: "web in Production: Running" }).getAttribute("href")).toBe(
            "/shop/prod/web",
        );
        // Still serving its previous Deployment, so it asks for a look instead of reading as down.
        expect(screen.getByRole("link", { name: "api in Production: Last deploy failed" }).className).toContain("attn");
        expect(screen.getByRole("link", { name: /^db in Production:/ }).className).toContain("failed");
        expect(screen.getByText("web deployed 26m ago")).toBeTruthy();
        expect(screen.getByRole("button", { name: "2 failed: api, db" })).toBeTruthy();
    });

    it("draws the Project's canvas in miniature, each App's logo, and who deployed last", () => {
        const startedAt = new Date(Date.now() - 26 * 60_000).toISOString();
        statuses = [
            live("web", "shop", "prod", { deploymentId: "d1", deploymentStartedAt: startedAt }),
            live("db", "shop", "prod", { deploymentStartedAt: new Date(Date.now() - 60 * 60_000).toISOString() }),
            live("preview", "shop", "stg"),
        ];
        const shop = {
            ...project("shop", "Shop", [
                { id: "prod", name: "Production", protected: false },
                { id: "stg", name: "Staging", protected: false },
            ]),
            apps: [
                cardApp("web", { public: true, lastDeployment: { id: "d1", triggeredBy: "Priya Natarajan" } }),
                cardApp("db", { appType: "POSTGRES" }),
                cardApp("preview", { environmentId: "stg" }),
            ],
            canvasPreview: { environmentId: "prod", connections: [{ source: "web", target: "db" }] },
        };
        renderTable([shop]);
        const card = screen.getByRole("article", { name: "Shop" });
        // The Environment the canvas opens on: its two Apps, the Internet card and both lines.
        expect(card.querySelectorAll(".minimap .mm-node")).toHaveLength(3);
        expect(card.querySelectorAll(".minimap .mm-edge.pub")).toHaveLength(1);
        expect(card.querySelectorAll(".minimap .mm-edge")).toHaveLength(2);
        const db = screen.getByRole("link", { name: "db in Production: Running" });
        expect(db.querySelector("img")?.getAttribute("src")).toBe("/template-icons/postgres.svg");
        expect(card.querySelector(".proj-foot .avatar")?.textContent).toBe("PN");
        expect(card.querySelector(".proj-foot .truncate")?.textContent).toBe("web deployed 26m ago by Priya Natarajan");
    });

    it("says a lone failed App's deploy failed only when its status proves it", () => {
        statuses = [live("db", "shop", "prod", { deploymentStatus: "ERROR", readyReplicas: 0 })];
        const shop = {
            ...project("shop", "Shop", [{ id: "prod", name: "Production", protected: false }]),
            apps: [cardApp("db")],
        };
        renderTable([shop]);
        // Its Replicas may have crashed after a good deploy.
        expect(screen.getByRole("button", { name: "1 failed: db · Failed" })).toBeTruthy();
        cleanup();
        statuses = [
            live("db", "shop", "prod", { deploymentStatus: "ERROR", readyReplicas: 0, errorMessage: "Build failed" }),
        ];
        renderTable([shop]);
        expect(screen.getByRole("button", { name: "1 failed: db · Last deploy failed" })).toBeTruthy();
    });

    it("says which App is deploying, and counts the Apps past eight in the last cell", () => {
        statuses = Array.from({ length: 10 }, (_, index) =>
            live(`app-${index}`, "big", "prod", index === 3 ? { deploymentStatus: "DEPLOYING" } : {}),
        );
        const big = {
            ...project("big", "Big", [{ id: "prod", name: "Production", protected: false }]),
            apps: statuses.map(({ appId }) => cardApp(appId)),
        };
        renderTable([big]);
        expect(screen.getByText("app-3 deploying now")).toBeTruthy();
        // Seven cells and the one counting the rest; a narrow card counts one more (CSS shows the one that fits).
        expect(screen.getAllByRole("link", { name: /^app-\d in Production/ })).toHaveLength(7);
        expect(screen.getByRole("button", { name: "3 more Apps: app-7, app-8, app-9" })).toBeTruthy();
        expect(screen.getByRole("button", { name: "4 more Apps: app-6, app-7, app-8, app-9" })).toBeTruthy();
    });

    it("searches the Projects and their Apps' names, and clears the search", () => {
        statuses = [live("checkout", "shop", "prod")];
        renderTable([
            {
                ...project("shop", "Shop", [{ id: "prod", name: "Production", protected: false }]),
                apps: [cardApp("checkout")],
            },
            project("blog", "Blog"),
        ]);
        const search = screen.getByRole("searchbox", { name: "Search Projects" });
        fireEvent.change(search, { target: { value: "check" } });
        expect(screen.getByRole("link", { name: "Open Shop" })).toBeTruthy();
        expect(screen.queryByRole("link", { name: "Open Blog" })).toBeNull();
        fireEvent.change(search, { target: { value: "nothing" } });
        expect(screen.getByText("No Project or App matches “nothing”")).toBeTruthy();
        fireEvent.click(screen.getByRole("button", { name: "Clear search" }));
        expect(screen.getByRole("link", { name: "Open Blog" })).toBeTruthy();
    });

    it("lays the Projects out as a list once chosen, and remembers it", async () => {
        renderTable([project("shop", "Shop")]);
        fireEvent.focus(screen.getByRole("radio", { name: "List" }));
        expect((await screen.findByRole("tooltip")).textContent).toBe("List");
        expect(screen.getByRole("list", { name: "Projects" }).className).not.toContain("as-list");
        fireEvent.click(screen.getByRole("radio", { name: "List" }));
        expect(screen.getByRole("list", { name: "Projects" }).className).toContain("as-list");
        expect(document.cookie).toContain("fp-projects-view=list");
        cleanup();
        renderTable([project("shop", "Shop")]);
        expect(screen.getByRole("list", { name: "Projects" }).className).toContain("as-list");
    });

    it("names each App beside its cell in a row of the list, and only by its glyph on a card", () => {
        statuses = [live("web", "shop", "prod"), live("api", "shop", "prod")];
        const shop = {
            ...project("shop", "Shop", [{ id: "prod", name: "Production", protected: false }]),
            apps: [cardApp("web"), cardApp("api")],
        };
        renderTable([shop]);
        const cells = () => within(screen.getByRole("list", { name: "Apps" }));
        expect(cells().getByRole("link", { name: /^web in Production/ }).textContent).toBe("");
        fireEvent.click(screen.getByRole("radio", { name: "List" }));
        expect(cells().getByRole("link", { name: /^web in Production/ }).textContent).toBe("web");
        expect(cells().getByRole("link", { name: /^api in Production/ }).textContent).toBe("api");
        expect(screen.getByRole("link", { name: "Open Shop" })).toBeTruthy();
        expect(screen.getByText("2 Apps · 1 Environment")).toBeTruthy();
    });

    it("hides menus from people who are not admins", () => {
        renderTable([project("p0", "Project 0")], false);
        expect(screen.queryByRole("button", { name: /menu$/ })).toBeNull();
    });

    it("shows 24 Project cards and 25 rows, then more on request", () => {
        const many = Array.from({ length: 27 }, (_, index) => project(`p${index}`, `Project ${index}`));
        renderTable(many);
        expect(screen.getAllByRole("link", { name: /^Open Project \d+$/ })).toHaveLength(24);
        expect(screen.getByText("Showing 24 of 27")).toBeTruthy();
        fireEvent.click(screen.getByRole("button", { name: "Load more" }));
        expect(screen.getAllByRole("link", { name: /^Open Project \d+$/ })).toHaveLength(27);
        expect(screen.queryByRole("button", { name: "Load more" })).toBeNull();
        fireEvent.click(screen.getByRole("radio", { name: "List" }));
        expect(screen.getAllByRole("link", { name: /^Open Project \d+$/ })).toHaveLength(25);
        expect(screen.getByText("Showing 25 of 27")).toBeTruthy();
    });

    it("says where the first App will run, with New Project for admins only", async () => {
        renderTable([]);
        expect(screen.getByText("Put your first App on Main")).toBeTruthy();
        expect(await screen.findByRole("button", { name: /New Project/ })).toBeTruthy();
        cleanup();
        renderTable([], false);
        expect(screen.getByText("You can't open any Project yet")).toBeTruthy();
        expect(screen.getByText("Ask an owner or admin for access to a Project.")).toBeTruthy();
        expect(screen.queryByRole("button", { name: /New Project/ })).toBeNull();
    });

    it("asks for a Compute before the first Project", () => {
        renderTable([], true, []);
        expect(screen.getByText("Connect a Compute first")).toBeTruthy();
        expect(screen.queryByRole("button", { name: /New Project/ })).toBeNull();
    });

    it("opens the page's New Project menu from the empty state through its link", async () => {
        mocks.search = new URLSearchParams("tab=x");
        renderTable([]);
        fireEvent.click(await screen.findByRole("button", { name: /New Project/ }));
        await waitFor(() =>
            expect(routing.navigate).toHaveBeenCalledWith(
                expect.objectContaining({ href: "/projects?tab=x&new=project", resetScroll: false }),
            ),
        );
    });

    it("renames a Project from its menu", () => {
        renderTable([project("shop", "Shop")]);
        openMenu("Shop");
        fireEvent.click(screen.getByRole("menuitem", { name: /Rename Project/ }));
        expect(screen.getByRole("dialog", { name: "Rename Project" })).toBeTruthy();
        fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
        expect(screen.queryByRole("dialog", { name: "Rename Project" })).toBeNull();
    });

    it("lifts Environment protection, then deletes the Project once its name is typed", async () => {
        const protections = [new ApiProblem(400, { detail: "Environment not found." }), { protected: false }];
        api.answer(appContracts.setEnvironmentProtection, () => protections.shift());
        const deletions = [
            new ApiProblem(400, { detail: "An App is still being restored." }),
            new ApiProblem(500, {}),
            undefined,
        ];
        api.answer(appContracts.deleteProject, () => deletions.shift());
        renderTable([
            project("shop", "Shop", [{ id: "prod", name: "Production", protected: true, deployedAt: new Date(0) }]),
        ]);
        openMenu("Shop");
        fireEvent.click(screen.getByRole("menuitem", { name: /Delete Project/ }));
        expect(screen.getByText("Deletes all its Apps and their data. This can't be undone.")).toBeTruthy();
        expect(screen.getByText("Turn off deletion protection to delete this Project.")).toBeTruthy();
        const row = within(screen.getByRole("list", { name: "Protected Environments" })).getByRole("listitem");
        expect(row.textContent).toContain("Deletion protection on");
        const remove = screen.getByRole("button", { name: "Delete Project" });
        // The name is asked for once nothing blocks the deletion, and can be copied.
        expect(screen.getByLabelText(/to confirm/).hasAttribute("disabled")).toBe(true);
        expect(screen.getByRole("button", { name: "Copy Shop" })).toBeTruthy();

        await act(async () => fireEvent.click(within(row).getByRole("button", { name: "Turn off" })));
        expect(row.textContent).toContain("Deletion protection on");
        await act(async () => fireEvent.click(within(row).getByRole("button", { name: "Turn off" })));
        expect(callsOf(appContracts.setEnvironmentProtection).at(-1)).toMatchObject({
            params: { environmentId: "prod" },
            body: { protected: false },
        });
        expect(row.textContent).toContain("Deletion protection off");
        expect(within(row).getByRole("button", { name: "Turn on" })).toBeTruthy();
        // Nothing protected any more, so nothing left to turn off.
        expect(screen.queryByText("Turn off deletion protection to delete this Project.")).toBeNull();
        expect(remove.hasAttribute("disabled")).toBe(true);
        fireEvent.change(screen.getByLabelText(/to confirm/), { target: { value: "Shop" } });
        expect(remove.hasAttribute("disabled")).toBe(false);

        await act(async () => fireEvent.click(remove));
        expect(callsOf(appContracts.deleteProject)[0]).toMatchObject({
            params: { projectId: "shop" },
            query: { confirmationName: "Shop", withoutLastBackup: "false" },
        });
        expect(screen.getByRole("dialog")).toBeTruthy();
        expect(screen.getByRole("alert").textContent).toBe("An App is still being restored.");
        await act(async () => fireEvent.click(remove));
        expect(screen.getByRole("alert").textContent).toBe("Something failed on our side. Try again.");
        await act(async () => fireEvent.click(remove));
        await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
        expect(mocks.toastSuccess).toHaveBeenCalledWith("Deletion started");
    });

    it("says a Project is being deleted, and does not open it", () => {
        const deleting = deletingProject({
            total: 1,
            deleted: 0,
            error: null,
            stopped: false,
            lastBackupFailed: false,
        });
        renderTable([deleting, project("p2", "Shop")]);
        expect(screen.getAllByText("Deleting · 0 of 1 App deleted")).toHaveLength(1);
        expect(screen.getByText("Lab")).toBeTruthy();
        expect(screen.queryByRole("link", { name: "Open Lab" })).toBeNull();
        expect(screen.getByRole("link", { name: "Open Shop" }).getAttribute("href")).toBe("/p2");
    });

    it("shows how many Apps a deletion has removed, over a bar, with a moving trash icon", () => {
        renderTable([deletingProject({ total: 20, deleted: 8, error: null, stopped: false, lastBackupFailed: false })]);

        const status = screen.getByText("Deleting · 8 of 20 Apps deleted");
        expect(status.querySelector("svg")?.getAttribute("class")).toContain("fastploy-trash-lid");
        const card = screen.getByRole("article", { name: "Lab" });
        expect(card.querySelector<HTMLElement>('[style*="width"]')?.style.width).toBe("40%");
        expect(screen.queryByText(/retry/)).toBeNull();
    });

    it("keeps the trash icon still for people who ask for less motion", () => {
        reducedMotion = true;
        renderTable([deletingProject({ total: 20, deleted: 8, error: null, stopped: false, lastBackupFailed: false })]);

        const icon = screen.getByText("Deleting · 8 of 20 Apps deleted").querySelector("svg");
        expect(icon).toBeTruthy();
        expect(icon?.getAttribute("class")).not.toContain("fastploy-trash-lid");
    });

    it("drops a deleted Project's card once the list no longer has it, and says so", () => {
        const { rerender } = renderTable([
            deletingProject({ total: 2, deleted: 1, error: null, stopped: false, lastBackupFailed: false }),
            project("p2", "Shop"),
        ]);
        expect(mocks.toastSuccess).not.toHaveBeenCalled();
        rerender(table([project("p2", "Shop")]));
        expect(screen.queryByText("Lab")).toBeNull();
        expect(screen.queryByText(/Deleting/)).toBeNull();
        expect(mocks.toastSuccess).toHaveBeenCalledExactlyOnceWith("Lab deleted");
    });

    it("shows why a deletion is retrying, and why it stopped with how to restart it", () => {
        renderTable([
            deletingProject({
                total: 3,
                deleted: 1,
                error: "Compute is offline.",
                stopped: false,
                lastBackupFailed: false,
            }),
        ]);
        expect(screen.getByText("Compute is offline.")).toBeTruthy();

        cleanup();
        renderTable([
            deletingProject({
                total: 3,
                deleted: 1,
                error: "Detach the shared Volume.",
                stopped: true,
                lastBackupFailed: false,
            }),
        ]);
        const status = screen.getByText("Deletion stopped · 1 of 3 Apps deleted");
        expect(status.querySelector("svg")?.getAttribute("class")).not.toContain("fastploy-trash-lid");
        expect(screen.getByText("Detach the shared Volume. Delete the Project again to retry.")).toBeTruthy();
    });

    it("deletes a Project stopped by a failed last Backup without one, once its name is typed", async () => {
        api.answer(appContracts.deleteProject, undefined);
        const error = "The Backup taken before deleting docs failed, so nothing of it was deleted.";
        renderTable([
            deletingProject({ total: 22, deleted: 21, error, stopped: true, lastBackupFailed: true }),
            deletingProject({
                total: 3,
                deleted: 1,
                error: "Detach the shared Volume.",
                stopped: true,
                lastBackupFailed: false,
            }),
        ]);
        // Only the deletion a failed Backup stopped offers it.
        expect(screen.getAllByRole("button", { name: "Delete without a last Backup" })).toHaveLength(1);

        fireEvent.click(screen.getByRole("button", { name: "Delete without a last Backup" }));
        const dialog = screen.getByRole("dialog");
        expect(within(dialog).getByText("Delete Lab without a last Backup?")).toBeTruthy();
        expect(dialog.textContent).toContain("is gone for good");
        const confirm = within(dialog).getByRole("button", { name: "Delete without a last Backup" });
        expect(confirm.hasAttribute("disabled")).toBe(true);
        fireEvent.change(within(dialog).getByLabelText(/to confirm/), { target: { value: "Lab" } });
        await act(async () => fireEvent.click(confirm));

        expect(callsOf(appContracts.deleteProject)[0]).toMatchObject({
            params: { projectId: "p1" },
            query: { confirmationName: "Lab", withoutLastBackup: "true" },
        });
    });

    it("offers no deletion without a last Backup to members", () => {
        renderTable(
            [deletingProject({ total: 2, deleted: 1, error: "x", stopped: true, lastBackupFailed: true })],
            false,
        );
        expect(screen.queryByRole("button", { name: "Delete without a last Backup" })).toBeNull();
    });

    it("says only that a Project without Apps is being deleted", () => {
        renderTable([deletingProject({ total: 0, deleted: 0, error: null, stopped: false, lastBackupFailed: false })]);
        expect(screen.getByText("Deleting")).toBeTruthy();
        expect(screen.getByRole("article", { name: "Lab" }).querySelector('[style*="width"]')).toBeNull();
    });

    it("says a Project whose deployed Apps were all deleted has none, not that nothing deployed", () => {
        const emptied = {
            ...project("lab", "Lab", [{ id: "prod", name: "Production", protected: true, deployedAt: new Date(0) }]),
            apps: [],
            holdsData: false,
        } as ProjectSummaryModel;
        renderTable([emptied]);
        openMenu("Lab");
        fireEvent.click(screen.getByRole("menuitem", { name: /Delete Project/ }));
        expect(screen.getByText("It has no Apps, so no data is lost.")).toBeTruthy();
        expect(screen.queryByText(/Nothing has deployed/)).toBeNull();
    });

    it("deletes a Project where nothing has deployed with a plain confirm", async () => {
        api.answer(appContracts.deleteProject, undefined);
        renderTable([project("lab", "Lab", [{ id: "prod", name: "Production", protected: false, deployedAt: null }])]);
        openMenu("Lab");
        fireEvent.click(screen.getByRole("menuitem", { name: /Delete Project/ }));
        expect(screen.getByText("Nothing has deployed in it yet, so no data is lost.")).toBeTruthy();
        expect(screen.queryByLabelText(/to confirm/)).toBeNull();
        expect(screen.queryByRole("list", { name: "Protected Environments" })).toBeNull();

        await act(async () => fireEvent.click(screen.getByRole("button", { name: "Delete Project" })));

        expect(callsOf(appContracts.deleteProject)[0]).toMatchObject({
            params: { projectId: "lab" },
            query: { confirmationName: "Lab", withoutLastBackup: "false" },
        });
        await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    });

    it("closes the delete dialog on cancel", () => {
        renderTable([project("shop", "Shop")]);
        openMenu("Shop");
        fireEvent.click(screen.getByRole("menuitem", { name: /Delete Project/ }));
        fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
        expect(screen.queryByRole("dialog")).toBeNull();
    });
});

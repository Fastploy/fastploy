import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { createTestApi } from "@/__tests__/api-test-client";
import { createTestRouter } from "@/__tests__/router-test.utils";
import { ApiProblem } from "@/shared/api/problem";
import { appContracts } from "@/shared/contracts/app";
import type { ProjectSummary as ProjectSummaryModel } from "@/shared/contracts/app/projects";
import type { ProjectDeletionModel } from "@/shared/model/project-extended.model";
import ProjectsTable from "./projects-table";

const mocks = vi.hoisted(() => ({
    search: new URLSearchParams(),
    toastSuccess: vi.fn(),
    toastError: vi.fn(),
}));
vi.mock("@/web/lib/utils/toast.utils", () => ({
    Toast: { fromMutation: (run: () => Promise<unknown>) => run().catch(() => undefined) },
}));
vi.mock("sonner", () => ({ toast: { success: mocks.toastSuccess, error: mocks.toastError } }));
vi.mock("@/web/components/custom/project-status-indicator", () => ({
    default: () => null,
    useProjectAppCount: (_projectId: string, appCount: number) => appCount,
}));
type EnvironmentFixture = { id: string; name: string; protected: boolean; deployedAt?: Date | null };
/** The server says a Project holds data once one of its Environments did (and it has Apps, as these all do). */
const project = (id: string, name: string, environments: EnvironmentFixture[] = []) =>
    ({
        id,
        name,
        apps: [{ id: `${id}-app` }],
        environments,
        holdsData: environments.some((environment) => environment.deployedAt !== null),
        createdAt: new Date(0),
    }) as unknown as ProjectSummaryModel;

const deletingProject = (deletion: ProjectDeletionModel) =>
    ({ ...project("p1", "Lab"), deletionRequestedAt: new Date(0), deletion }) as ProjectSummaryModel;

let reducedMotion = false;
let api: ReturnType<typeof createTestApi>;
let routing = createTestRouter();

function table(data: ProjectSummaryModel[], isAdmin = true, hasCompute = true) {
    return (
        <routing.wrapper>
            <api.wrapper>
                <ProjectsTable data={data} isAdmin={isAdmin} hasCompute={hasCompute} />
            </api.wrapper>
        </routing.wrapper>
    );
}

const renderTable = (data: ProjectSummaryModel[], isAdmin = true, hasCompute = true) => {
    routing = createTestRouter(`/projects?${mocks.search}`);
    return render(table(data, isAdmin, hasCompute));
};
const callsOf = (contract: (typeof appContracts)[keyof typeof appContracts]) =>
    api.calls.filter((call) => call.contract === contract);

function openMenu(name: string) {
    fireEvent.keyDown(screen.getByRole("button", { name: `Open ${name} menu` }), { key: "ArrowDown" });
}

beforeEach(() => {
    mocks.search = new URLSearchParams();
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
    it("lists Projects as rows with counts, and searches long lists", () => {
        const many = Array.from({ length: 8 }, (_, index) => project(`p${index}`, `Project ${index}`));
        renderTable([{ ...project("shop", "shop", [{ id: "e", name: "Prod", protected: false }]) }, ...many]);
        expect(screen.getByText("1 App · 1 Environment")).toBeTruthy();
        expect(screen.getByText("S")).toBeTruthy();
        expect(screen.getByRole("link", { name: "Open shop" }).getAttribute("href")).toBe("/shop");
        expect(screen.getByRole("button", { name: "Open shop menu" })).toBeTruthy();
        fireEvent.change(screen.getByPlaceholderText("Search Projects…"), { target: { value: "nothing" } });
        expect(screen.getByText("No Projects match your search")).toBeTruthy();
    });

    it("skips search for short lists and hides menus from people who are not admins", () => {
        renderTable(
            Array.from({ length: 8 }, (_, index) => project(`p${index}`, `Project ${index}`)),
            false,
        );
        expect(screen.queryByPlaceholderText("Search Projects…")).toBeNull();
        expect(screen.queryByRole("button", { name: /menu$/ })).toBeNull();
    });

    it("pages Project rows past ten", () => {
        renderTable(Array.from({ length: 11 }, (_, index) => project(`p${index}`, `Project ${index}`)));
        expect(screen.getAllByRole("link", { name: /^Open Project \d+$/ })).toHaveLength(10);
        expect(screen.getByText("Page 1 of 2")).toBeTruthy();
    });

    it("says when there are no Projects, with New Project for admins only", async () => {
        renderTable([]);
        expect(screen.getByText("No Projects yet")).toBeTruthy();
        expect(await screen.findByRole("button", { name: /New Project/ })).toBeTruthy();
        cleanup();
        renderTable([], false);
        expect(screen.queryByRole("button", { name: /New Project/ })).toBeNull();
    });

    it("asks for a Compute before the first Project", () => {
        renderTable([], true, false);
        expect(screen.getByText("Add a Compute to run them on first.")).toBeTruthy();
        expect(screen.queryByRole("button", { name: /New Project/ })).toBeNull();
    });

    it("opens the New Project menu from the URL and clears it on close", async () => {
        Element.prototype.scrollIntoView = vi.fn();
        mocks.search = new URLSearchParams("new=project&tab=x");
        renderTable([]);
        const menu = await screen.findByRole("dialog", { name: "New Project" });
        fireEvent.keyDown(menu, { key: "Escape" });
        await waitFor(() =>
            expect(routing.navigate).toHaveBeenCalledWith(
                expect.objectContaining({ href: "/projects?tab=x", replace: true, resetScroll: false }),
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
        const { container } = renderTable([
            deletingProject({ total: 20, deleted: 8, error: null, stopped: false, lastBackupFailed: false }),
        ]);

        const status = screen.getByText("Deleting · 8 of 20 Apps deleted");
        expect(status.querySelector("svg")?.getAttribute("class")).toContain("fastploy-trash-lid");
        expect(container.querySelector<HTMLElement>('[style*="width"]')?.style.width).toBe("40%");
        expect(screen.queryByText(/retry/)).toBeNull();
    });

    it("keeps the trash icon still for people who ask for less motion", () => {
        reducedMotion = true;
        renderTable([deletingProject({ total: 20, deleted: 8, error: null, stopped: false, lastBackupFailed: false })]);

        const icon = screen.getByText("Deleting · 8 of 20 Apps deleted").querySelector("svg");
        expect(icon).toBeTruthy();
        expect(icon?.getAttribute("class")).not.toContain("fastploy-trash-lid");
    });

    it("drops a deleted Project's row once the list no longer has it, and says so", () => {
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
        const { container } = renderTable([
            deletingProject({ total: 0, deleted: 0, error: null, stopped: false, lastBackupFailed: false }),
        ]);
        expect(screen.getByText("Deleting")).toBeTruthy();
        expect(container.querySelector('[style*="width"]')).toBeNull();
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

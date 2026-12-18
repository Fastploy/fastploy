import { act, render as baseRender, cleanup, fireEvent, screen, waitFor } from "@testing-library/react";
import { createTestApi } from "@/__tests__/api-test-client";
import { createTestRouter } from "@/__tests__/router-test.utils";
import type { Contract } from "@/shared/api/contract";
import { ApiProblem } from "@/shared/api/problem";
import { appContracts } from "@/shared/contracts/app";
import { TooltipProvider } from "@/web/components/ui/tooltip";
import EnvironmentSwitcher from "./environment-switcher";
import { NewMenuProvider } from "./new-menu";

let api: ReturnType<typeof createTestApi>;
let routing: ReturnType<typeof createTestRouter>;
const render = (ui: React.ReactElement) => {
    routing = createTestRouter(`/project-1/production/api/logs?${mocks.search}`);
    return baseRender(ui, {
        wrapper: ({ children }) => (
            <routing.wrapper>
                <api.wrapper>
                    <TooltipProvider>{children}</TooltipProvider>
                </api.wrapper>
            </routing.wrapper>
        ),
    });
};
const callsOf = (contract: Contract) => api.calls.filter((call) => call.contract === contract);

const mocks = vi.hoisted(() => ({ search: "logs=d-1&import=compose&view=list", confirm: vi.fn(), canCreate: false }));
vi.mock("@/web/lib/permissions/use-permissions", () => ({
    usePermissions: () => ({
        permissions: { canCreateApp: (projectId: string) => mocks.canCreate && projectId === "project-1" },
    }),
}));
vi.mock("@/web/lib/states/zustand.states", async (importActual) => ({
    ...(await importActual<object>()),
    useConfirmDialog: { getState: () => ({ openConfirmDialog: mocks.confirm }) },
}));
vi.mock("@/web/lib/utils/toast.utils", () => ({
    Toast: { fromMutation: (run: () => Promise<unknown>) => run().catch(() => undefined) },
}));
vi.mock("./export-to-file-dialog", () => ({
    ExportToFileDialog: ({ open, environment }: { open: boolean; environment?: { name: string } }) =>
        open && environment ? <p>Exporting {environment.name}</p> : null,
}));
vi.mock("@/web/components/custom/environment-variable-editor", () => ({
    EnvironmentVariableEditor: ({ value, onChange }: { value: string; onChange: (value: string) => void }) => (
        <textarea aria-label="Shared variables" value={value} onChange={(event) => onChange(event.target.value)} />
    ),
}));

const COMPUTE_ID = "3f0c8a52-6a55-4d6e-9a4b-1f0f9a1d2c3e";
const environment = (id: string, name: string, type: string, protectedEnvironment = false) => ({
    id,
    name,
    type,
    protected: protectedEnvironment,
    deployedAt: null,
    slug: id,
    organizationId: "org-1",
    projectId: "project-1",
    computeId: "compute-1",
    createdAt: new Date(0),
    updatedAt: new Date(0),
    compute: { id: "compute-1", name: "Main", status: "READY" },
    appCount: 0,
});
const production = environment("production", "Production", "PRODUCTION");
const staging = environment("staging", "Staging", "STAGING");

function renderSwitcher(
    environments = [production, staging],
    canManage = true,
    selectedEnvironmentId = "production",
    zeeliVaultLink?: never,
) {
    render(
        <EnvironmentSwitcher
            projectId="project-1"
            project={{ id: "project-1", name: "Lab" } as never}
            environments={environments as never}
            computeResources={[{ id: COMPUTE_ID, name: "Main" }] as never}
            selectedEnvironmentId={selectedEnvironmentId}
            canManage={canManage}
            zeeliVaultLink={zeeliVaultLink}
        />,
    );
}

function openMenu() {
    fireEvent.keyDown(screen.getByRole("button", { name: /Environment:/ }), { key: "ArrowDown" });
}

beforeEach(() => {
    mocks.confirm.mockResolvedValue(true);
    api = createTestApi();
    api.answer(appContracts.getZeeliVaultChoices, { choices: null });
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
    mocks.search = "logs=d-1&import=compose&view=list";
    mocks.canCreate = false;
});

describe("EnvironmentSwitcher", () => {
    it("switches Environment, dropping App-specific query state", () => {
        renderSwitcher();
        expect(screen.getByRole("button", { name: "Environment: Production" })).toBeTruthy();
        openMenu();
        expect(screen.getByText("Staging · Compute Main")).toBeTruthy();
        fireEvent.click(screen.getByRole("menuitem", { name: /^Staging/ }));
        expect(routing.navigate).toHaveBeenCalledWith(
            expect.objectContaining({
                href: "/project-1/staging?view=list",
                replace: true,
                resetScroll: false,
            }),
        );
    });

    it("offers only switching to people who cannot manage Environments", () => {
        renderSwitcher([production], false, "missing");
        expect(screen.getByRole("button", { name: "Environment: none" }).textContent).toContain("Select Environment");
        openMenu();
        expect(screen.queryByRole("menuitem", { name: /New Environment/ })).toBeNull();
    });

    it("renames the Project", async () => {
        api.answer(appContracts.renameProject, { id: "project-1" });
        renderSwitcher();
        openMenu();
        fireEvent.click(screen.getByRole("menuitem", { name: /Rename Project/ }));
        fireEvent.change(screen.getByLabelText("Name"), { target: { value: "Lab 2" } });
        expect(screen.getByRole("dialog", { name: "Rename Project" })).toBeTruthy();
        await act(async () => fireEvent.click(screen.getByRole("button", { name: "Rename" })));
        expect(callsOf(appContracts.renameProject)[0]?.body).toEqual({ projectId: "project-1", name: "Lab 2" });
    });

    it("creates an Environment and opens it", async () => {
        const created = [new ApiProblem(400, { detail: "Compute not found." }), { ...staging, id: "preview" }];
        api.answer(appContracts.createEnvironment, () => created.shift());
        renderSwitcher();
        openMenu();
        fireEvent.click(screen.getByRole("menuitem", { name: /New Environment/ }));
        const create = screen.getByRole("button", { name: "Create Environment" });
        expect(create.hasAttribute("disabled")).toBe(true);
        fireEvent.change(screen.getByLabelText("Name"), { target: { value: "Preview" } });
        await act(async () => fireEvent.click(create));
        await waitFor(() =>
            expect(callsOf(appContracts.createEnvironment)[0]?.body).toEqual({
                name: "Preview",
                type: "STAGING",
                computeId: COMPUTE_ID,
                projectId: "project-1",
            }),
        );
        expect(routing.navigate).not.toHaveBeenCalled();
        await act(async () => fireEvent.click(screen.getByRole("button", { name: "Create Environment" })));
        await waitFor(() =>
            expect(routing.navigate).toHaveBeenCalledWith(
                expect.objectContaining({
                    href: "/project-1/preview?view=list",
                    replace: true,
                    resetScroll: false,
                }),
            ),
        );
        await waitFor(() => expect(screen.queryByRole("dialog", { name: "New Environment" })).toBeNull());
    });

    it("duplicates the selected Environment onto its Compute and opens the copy", async () => {
        api.answer(appContracts.createEnvironment, { ...staging, id: "copy" });
        renderSwitcher([{ ...production, computeId: COMPUTE_ID }, staging]);
        openMenu();
        fireEvent.click(screen.getByRole("menuitem", { name: /Duplicate Environment/ }));
        const dialog = screen.getByRole("dialog", { name: "Duplicate Production" });
        expect(dialog.textContent).toContain("Data, domains and Deployments stay behind.");
        const duplicate = screen.getByRole("button", { name: "Duplicate Environment" });
        expect(duplicate.hasAttribute("disabled")).toBe(true);
        fireEvent.change(screen.getByLabelText("Name"), { target: { value: "Staging 2" } });
        await act(async () => fireEvent.click(duplicate));
        await waitFor(() =>
            expect(callsOf(appContracts.createEnvironment)[0]?.body).toEqual({
                name: "Staging 2",
                type: "STAGING",
                computeId: COMPUTE_ID,
                projectId: "project-1",
                copyFromEnvironmentId: "production",
            }),
        );
        await waitFor(() =>
            expect(routing.navigate).toHaveBeenCalledWith(
                expect.objectContaining({ href: "/project-1/copy?view=list" }),
            ),
        );

        // A new Environment after a duplicate copies nothing.
        openMenu();
        fireEvent.click(screen.getByRole("menuitem", { name: /New Environment/ }));
        expect(screen.getByRole("dialog", { name: "New Environment" })).toBeTruthy();
    });

    it("toggles protection and deletes an Environment after a plain confirm", async () => {
        api.answer(appContracts.setEnvironmentProtection, { protected: true });
        api.answer(appContracts.deleteEnvironment, undefined);
        renderSwitcher();
        openMenu();
        fireEvent.click(screen.getByRole("menuitem", { name: /Environment settings/ }));
        expect(screen.getByText("Production · runs on Compute Main")).toBeTruthy();
        await act(async () => fireEvent.click(screen.getByRole("switch")));
        expect(callsOf(appContracts.setEnvironmentProtection)[0]).toMatchObject({
            params: { environmentId: "production" },
            body: { protected: true },
        });

        expect(screen.queryByLabelText(/to confirm/)).toBeNull();
        const remove = screen.getByRole("button", { name: /Delete Environment/ });
        mocks.confirm.mockResolvedValueOnce(false);
        await act(async () => fireEvent.click(remove));
        expect(callsOf(appContracts.deleteEnvironment)).toEqual([]);
        await act(async () => fireEvent.click(remove));
        expect(mocks.confirm).toHaveBeenLastCalledWith(
            expect.objectContaining({ title: "Delete Production?", okButton: "Delete Environment", destructive: true }),
        );
        expect(callsOf(appContracts.deleteEnvironment)[0]).toMatchObject({
            params: { environmentId: "production" },
            query: { confirmationName: "Production" },
        });
        await waitFor(() =>
            expect(routing.navigate).toHaveBeenCalledWith(
                expect.objectContaining({
                    href: "/project-1/staging?view=list",
                    replace: true,
                    resetScroll: false,
                }),
            ),
        );
    });

    it("leaves for Projects after deleting the last Environment, and explains protection", async () => {
        api.answer(appContracts.deleteEnvironment, undefined);
        renderSwitcher([production]);
        openMenu();
        fireEvent.click(screen.getByRole("menuitem", { name: /Environment settings/ }));
        const remove = screen.getByRole("button", { name: /Delete Environment/ });
        await act(async () => fireEvent.submit(remove.closest("form") as HTMLFormElement));
        await waitFor(() =>
            expect(routing.navigate).toHaveBeenCalledWith(expect.objectContaining({ href: "/projects" })),
        );
        cleanup();

        api.answer(appContracts.setEnvironmentProtection, new ApiProblem(400, { detail: "Environment not found." }));
        renderSwitcher([environment("production", "Production", "PRODUCTION", true)]);
        openMenu();
        fireEvent.click(screen.getByRole("menuitem", { name: /Environment settings/ }));
        expect(screen.getByText("Turn off deletion protection to delete this Environment.")).toBeTruthy();
        expect(screen.getByRole("button", { name: /Delete Environment/ }).hasAttribute("disabled")).toBe(true);
        await act(async () => fireEvent.click(screen.getByRole("switch")));
        expect(callsOf(appContracts.setEnvironmentProtection).at(-1)).toMatchObject({
            body: { protected: false },
        });
    });

    it("asks for the Apps to go first only when the Environment has some", () => {
        renderSwitcher([{ ...production, appCount: 2 }]);
        openMenu();
        fireEvent.click(screen.getByRole("menuitem", { name: /Environment settings/ }));
        expect(screen.getByText("Delete its 2 Apps first.")).toBeTruthy();
        expect(screen.getByRole("button", { name: /Delete Environment/ }).hasAttribute("disabled")).toBe(true);
        cleanup();
        renderSwitcher([production]);
        openMenu();
        fireEvent.click(screen.getByRole("menuitem", { name: /Environment settings/ }));
        expect(screen.queryByText(/first\.$/)).toBeNull();
    });

    it("edits the Environment's shared variables", async () => {
        api.answer(appContracts.getSharedVariables, { variables: "API_URL=https://api" });
        api.answer(appContracts.saveSharedVariables, undefined);
        renderSwitcher();
        openMenu();
        fireEvent.click(screen.getByRole("menuitem", { name: /Shared variables/ }));
        const editor = (await screen.findByRole("textbox", { name: "Shared variables" })) as HTMLTextAreaElement;
        expect(editor.value).toBe("API_URL=https://api");
        expect(screen.getByRole("button", { name: "Save changes" }).hasAttribute("disabled")).toBe(true);
        fireEvent.change(editor, { target: { value: "API_URL=https://new" } });
        await act(async () => fireEvent.click(screen.getByRole("button", { name: "Save changes" })));
        expect(callsOf(appContracts.saveSharedVariables)[0]).toMatchObject({
            params: { environmentId: "production" },
            body: { variables: "API_URL=https://new" },
        });
        await waitFor(() => expect(screen.queryByRole("textbox", { name: "Shared variables" })).toBeNull());
    });

    it("shows why shared variables could not load", async () => {
        const answers = [new ApiProblem(400, { detail: "Environment not found." }), { variables: "" }];
        api.answer(appContracts.getSharedVariables, () => answers.shift());
        renderSwitcher();
        openMenu();
        fireEvent.click(screen.getByRole("menuitem", { name: /Shared variables/ }));
        expect(await screen.findByText("Environment not found.")).toBeTruthy();
        fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
        openMenu();
        fireEvent.click(screen.getByRole("menuitem", { name: /Shared variables/ }));
        expect(((await screen.findByRole("textbox", { name: "Shared variables" })) as HTMLTextAreaElement).value).toBe(
            "",
        );
    });

    it("shows the Environment's Zeeli Vault link in its settings", () => {
        renderSwitcher(undefined, undefined, undefined, {
            vaultOrganizationName: "Acme",
            vaultProjectName: "api",
            vaultEnvironmentName: "production",
            autoDeploy: true,
            latestVersion: 3,
            lastCheckedAt: null,
            lastError: null,
        } as never);
        openMenu();
        fireEvent.click(screen.getByRole("menuitem", { name: /Environment settings/ }));
        expect(screen.getByText("Acme / api / production")).toBeTruthy();
    });

    it("opens the settings with the result when Zeeli Vault sends people back", () => {
        mocks.search = "zeeliVault=connected";
        renderSwitcher();
        expect(screen.getByRole("dialog", { name: "Production settings" })).toBeTruthy();
        expect(screen.getByRole("alert").textContent).toBe("Zeeli Vault connected.");
        cleanup();
        renderSwitcher(undefined, false);
        expect(screen.queryByRole("dialog")).toBeNull();
    });
});

it("offers Export to fastploy.yaml only for an Environment whose Apps are in no file", async () => {
    renderSwitcher();
    openMenu();
    expect(await screen.findByRole("menuitem", { name: /Environment settings/ })).toBeTruthy();
    expect(screen.queryByRole("menuitem", { name: /Export to fastploy.yaml/ })).toBeNull();
    cleanup();

    render(
        <EnvironmentSwitcher
            projectId="project-1"
            project={{ id: "project-1", name: "Lab" } as never}
            environments={[{ ...production, appCount: 2 }] as never}
            computeResources={[] as never}
            selectedEnvironmentId="production"
            canManage
            fileStackHref="/project-1/production/stacks/stack-1"
        />,
    );
    openMenu();
    expect(await screen.findByRole("menuitem", { name: /Environment settings/ })).toBeTruthy();
    expect(screen.queryByRole("menuitem", { name: /Export to fastploy.yaml/ })).toBeNull();
    cleanup();

    render(
        <EnvironmentSwitcher
            projectId="project-1"
            project={{ id: "project-1", name: "Lab" } as never}
            environments={[{ ...production, appCount: 2 }] as never}
            computeResources={[] as never}
            selectedEnvironmentId="production"
            canManage
        />,
    );
    openMenu();
    fireEvent.click(await screen.findByRole("menuitem", { name: /Export to fastploy.yaml/ }));
    expect(await screen.findByText("Exporting Production")).toBeTruthy();
});

it("opens the fastploy.yaml Stack of the Environment from its menu, for those who only read it too", async () => {
    render(
        <EnvironmentSwitcher
            projectId="project-1"
            project={{ id: "project-1", name: "Lab" } as never}
            environments={[production] as never}
            computeResources={[] as never}
            selectedEnvironmentId="production"
            canManage={false}
            fileStackHref="/project-1/production/stacks/stack-1"
        />,
    );
    openMenu();
    const stack = await screen.findByRole("menuitem", { name: "fastploy.yaml Stack" });
    expect(stack.getAttribute("href")).toBe("/project-1/production/stacks/stack-1");
    expect(screen.queryByRole("menuitem", { name: /Environment settings/ })).toBeNull();
    cleanup();

    renderSwitcher();
    openMenu();
    await screen.findByRole("menuitem", { name: /Environment settings/ });
    expect(screen.queryByRole("menuitem", { name: "fastploy.yaml Stack" })).toBeNull();
});

it("offers people who may add Apps the ways to make a Stack while the Environment has none, in the canvas's New menu", async () => {
    const newMenu = { open: vi.fn(), register: vi.fn() };
    const switcher = (fileStackHref?: string) => (
        <NewMenuProvider value={newMenu}>
            <EnvironmentSwitcher
                projectId="project-1"
                project={{ id: "project-1", name: "Lab" } as never}
                environments={[production] as never}
                computeResources={[] as never}
                selectedEnvironmentId="production"
                canManage={false}
                fileStackHref={fileStackHref}
            />
        </NewMenuProvider>
    );
    mocks.canCreate = true;
    render(switcher());
    openMenu();
    fireEvent.click(await screen.findByRole("menuitem", { name: "Add a fastploy.yaml Stack" }));
    expect(newMenu.open).toHaveBeenCalledExactlyOnceWith("file");
    await waitFor(() => expect(screen.queryByRole("menu")).toBeNull());
    openMenu();
    fireEvent.click(await screen.findByRole("menuitem", { name: "Import Compose" }));
    expect(newMenu.open).toHaveBeenLastCalledWith("compose");
    cleanup();

    render(switcher("/project-1/production/stacks/stack-1"));
    openMenu();
    expect(await screen.findByRole("menuitem", { name: "fastploy.yaml Stack" })).toBeTruthy();
    expect(screen.queryByRole("menuitem", { name: "Add a fastploy.yaml Stack" })).toBeNull();
    expect(screen.queryByRole("menuitem", { name: "Import Compose" })).toBeNull();
    cleanup();

    mocks.canCreate = false;
    render(switcher());
    openMenu();
    expect(await screen.findByRole("menuitem", { name: /^Production/ })).toBeTruthy();
    expect(screen.queryByRole("menuitem", { name: "Add a fastploy.yaml Stack" })).toBeNull();
    expect(screen.queryByRole("menuitem", { name: "Import Compose" })).toBeNull();
});

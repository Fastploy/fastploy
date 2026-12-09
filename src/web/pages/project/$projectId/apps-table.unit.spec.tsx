import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { createTestApp } from "@/__tests__/app-test.utils";
import AppTable from "./apps-table";

const mocks = vi.hoisted(() => ({
    confirm: vi.fn(),
    input: vi.fn(),
    removeActivities: vi.fn(),
    deleteApp: vi.fn(),
    renameApp: vi.fn(),
    permissions: {
        canWriteApp: (): boolean => true,
        canCreateApp: (): boolean => true,
        canDeleteApp: (): boolean => true,
    },
    deploy: vi.fn(),
    startApp: vi.fn(),
    stopApp: vi.fn(),
    toastSuccess: vi.fn(),
    toastError: vi.fn(),
}));
vi.mock("sonner", () => ({ toast: { success: mocks.toastSuccess, error: mocks.toastError } }));
vi.mock("@/web/lib/utils/toast.utils", () => ({
    Toast: { fromMutation: (run: () => Promise<unknown>) => run().catch(() => undefined) },
}));
// Deleting, starting and stopping answer through the API; renaming is the only other change the rows start.
vi.mock("@/web/lib/api/use-api", () => ({
    useApiMutation: ({ path }: { path: string }) => ({
        isPending: false,
        mutateAsync: (input: { params: { appId: string } }) => {
            if (path === "/apps/:appId") return mocks.deleteApp(input.params.appId);
            if (path === "/apps/:appId/start") return mocks.startApp(input.params.appId);
            if (path === "/apps/:appId/stop") return mocks.stopApp(input.params.appId);
            return mocks.renameApp(input);
        },
    }),
}));
vi.mock("@/web/lib/hooks/use-deploy-app", () => ({ useDeployApp: () => mocks.deploy }));
vi.mock("@/web/lib/states/zustand.states", () => ({
    useConfirmDialog: (select: (state: object) => unknown) => select({ openConfirmDialog: mocks.confirm }),
    useInputDialog: (select: (state: object) => unknown) => select({ openInputDialog: mocks.input }),
    useDeploymentActivity: (select: (state: object) => unknown) =>
        select({ removeActivitiesForApp: mocks.removeActivities }),
}));
// The table itself has its own specs; these rows expose what AppTable hands it.
vi.mock("@/web/components/custom/simple-data-table", () => ({
    SimpleDataTable: ({
        data,
        columns,
        actionCol,
        onRowSelectionUpdate,
        onItemClickLink,
    }: {
        data: { id: string; name: string }[];
        columns: [string, string, boolean, ((item: object) => React.ReactNode)?][];
        actionCol: (item: object) => React.ReactNode;
        onRowSelectionUpdate: (items: object[]) => void;
        onItemClickLink: (item: object) => string;
    }) => (
        <div>
            <button type="button" onClick={() => onRowSelectionUpdate(data)}>
                select all
            </button>
            {data.map((item) => (
                <div key={item.id} data-href={onItemClickLink(item)}>
                    {item.name}
                    {columns.find(([key]) => key === "status")?.[3]?.(item)}
                    {actionCol(item)}
                </div>
            ))}
        </div>
    ),
}));
vi.mock("@/web/components/custom/app-status-indicator", () => ({ default: () => null }));

const api = createTestApp({ id: "api", name: "API" });
const failed = createTestApp({
    id: "old",
    name: "Old",
    deletionStatus: "FAILED",
    deletionError: "Detach the shared Volume first.",
});
const deleting = createTestApp({ id: "gone", name: "Gone", deletionStatus: "RUNNING" });

function renderTable(apps = [api, failed, deleting]) {
    return render(<AppTable app={apps} projectId="project-1" permissions={mocks.permissions as never} />);
}

function openMenu(name: string) {
    fireEvent.keyDown(screen.getByRole("button", { name: `Open ${name} menu` }), { key: "ArrowDown" });
}

beforeEach(() => {
    mocks.permissions = { canWriteApp: () => true, canCreateApp: () => true, canDeleteApp: () => true };
});

afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
    vi.clearAllMocks();
});

describe("AppTable", () => {
    it("links rows to the App panel, or the canvas while an App is being deleted", () => {
        const { container } = renderTable();
        const links = [...container.querySelectorAll("[data-href]")].map((row) => row.getAttribute("data-href"));
        expect(links).toEqual([
            "/project-1/demo-environment/api",
            "/project-1/demo-environment",
            "/project-1/demo-environment",
        ]);
    });

    it("deletes an App after confirmation and forgets its deploy activity", async () => {
        mocks.confirm.mockResolvedValueOnce(false).mockResolvedValueOnce(true);
        mocks.deleteApp.mockResolvedValue(undefined);
        renderTable();
        openMenu("API");
        await act(async () => fireEvent.click(screen.getByRole("menuitem", { name: "Delete App" })));
        expect(mocks.deleteApp).not.toHaveBeenCalled();
        openMenu("API");
        await act(async () => fireEvent.click(screen.getByRole("menuitem", { name: "Delete App" })));
        expect(mocks.confirm).toHaveBeenLastCalledWith(
            expect.objectContaining({ title: "Delete API?", okButton: "Delete App" }),
        );
        expect(mocks.deleteApp).toHaveBeenCalledWith("api");
        expect(mocks.removeActivities).toHaveBeenCalledWith("api");
        expect(screen.queryByText("API")).toBeNull();
    });

    it("asks for the typed name before deleting a database or an App with Volumes", async () => {
        const db = createTestApp({ id: "db", name: "db", appType: "POSTGRES" });
        mocks.input.mockResolvedValueOnce(undefined).mockResolvedValueOnce("db");
        mocks.deleteApp.mockResolvedValue(undefined);
        renderTable([db]);
        openMenu("db");
        await act(async () => fireEvent.click(screen.getByRole("menuitem", { name: "Delete App" })));
        expect(mocks.input).toHaveBeenCalledWith(
            expect.objectContaining({
                title: "Delete db?",
                description: "Deletes db, its data and its domains. This can't be undone.",
                confirmationValue: "db",
                destructive: true,
            }),
        );
        expect(mocks.deleteApp).not.toHaveBeenCalled();
        openMenu("db");
        await act(async () => fireEvent.click(screen.getByRole("menuitem", { name: "Delete App" })));
        expect(mocks.deleteApp).toHaveBeenCalledWith("db");
        expect(mocks.confirm).not.toHaveBeenCalled();
    });

    it("asks for a typed phrase before deleting a selection that holds data", async () => {
        const db = createTestApp({ id: "db", name: "db", appType: "POSTGRES" });
        mocks.input.mockResolvedValue("delete 2 apps");
        mocks.deleteApp.mockResolvedValue(undefined);
        renderTable([api, db]);
        fireEvent.click(screen.getByRole("button", { name: "select all" }));
        await act(async () => fireEvent.click(screen.getByRole("button", { name: /Delete/ })));
        expect(mocks.input).toHaveBeenCalledWith(
            expect.objectContaining({
                description: "Deletes 2 Apps, their data and domains. This can't be undone.",
                confirmationValue: "delete 2 apps",
            }),
        );
        expect(mocks.deleteApp).toHaveBeenCalledTimes(2);
    });

    it("retries a failed deletion and blocks a running one", async () => {
        mocks.confirm.mockResolvedValue(true);
        mocks.deleteApp.mockRejectedValue(new Error("refused"));
        renderTable();
        expect(screen.getByText("Deletion failed")).toBeTruthy();
        expect(screen.getByText("Detach the shared Volume first.").getAttribute("title")).toBe(
            "Detach the shared Volume first.",
        );
        expect(screen.getByText("Deleting")).toBeTruthy();
        openMenu("Old");
        expect(screen.getByRole("menuitem", { name: /Rename App/ }).getAttribute("aria-disabled")).toBe("true");
        await act(async () => fireEvent.click(screen.getByRole("menuitem", { name: "Retry deletion" })));
        expect(mocks.confirm).toHaveBeenCalledWith(
            expect.objectContaining({ title: "Retry deleting Old?", okButton: "Retry deletion" }),
        );
        expect(mocks.removeActivities).not.toHaveBeenCalled();
        fireEvent.keyDown(document.activeElement ?? document.body, { key: "Escape" });
        cleanup();
        renderTable();
        openMenu("Gone");
        expect(screen.getByRole("menuitem", { name: "Delete App" }).getAttribute("aria-disabled")).toBe("true");
    });

    it("says when a deletion waits for its last Backups", () => {
        renderTable([
            createTestApp({
                id: "db",
                name: "DB",
                deletionStatus: "PENDING",
                deletionRequestedAt: new Date("2026-10-13T10:00:00Z"),
                deletionStartedAt: new Date("2026-10-13T10:00:01Z"),
            }),
        ]);
        expect(screen.getByText("Taking a last backup…")).toBeTruthy();
        expect(screen.queryByText("Deleting")).toBeNull();
    });

    it("renames an App from its menu", async () => {
        mocks.input.mockResolvedValue("Gateway");
        mocks.renameApp.mockResolvedValue({ id: "api" });
        renderTable();
        openMenu("API");
        await act(async () => fireEvent.click(screen.getByRole("menuitem", { name: /Rename App/ })));
        expect(mocks.renameApp).toHaveBeenCalledWith({ params: { appId: "api" }, body: { name: "Gateway" } });
    });

    it("offers only the actions a person may take", () => {
        mocks.permissions = { ...mocks.permissions, canDeleteApp: () => false };
        renderTable([api]);
        openMenu("API");
        expect(screen.getByRole("menuitem", { name: /Rename App/ })).toBeTruthy();
        expect(screen.queryByRole("menuitem", { name: "Delete App" })).toBeNull();
        cleanup();
        mocks.permissions = { ...mocks.permissions, canCreateApp: () => false, canDeleteApp: () => true };
        renderTable([api]);
        openMenu("API");
        expect(screen.queryByRole("menuitem", { name: /Rename App/ })).toBeNull();
        expect(screen.getByRole("menuitem", { name: "Delete App" })).toBeTruthy();
    });

    it("deploys, starts and stops the selected Apps together", async () => {
        const web = createTestApp({ id: "web", name: "Web" });
        mocks.deploy.mockResolvedValueOnce(true).mockResolvedValueOnce(false);
        mocks.startApp.mockResolvedValue(undefined);
        mocks.stopApp.mockResolvedValue(undefined);
        mocks.confirm.mockResolvedValue(true);
        renderTable([api, web, failed]);
        fireEvent.click(screen.getByRole("button", { name: "select all" }));
        expect(screen.getByText("2 Apps selected")).toBeTruthy();
        await act(async () => fireEvent.click(screen.getByRole("button", { name: /Deploy/ })));
        expect(mocks.deploy).toHaveBeenCalledWith(
            {
                id: "api",
                name: "API",
                projectId: "project-1",
                environmentId: "demo-environment",
                projectName: "Demo Project",
                sourceType: "CONTAINER",
            },
            false,
            { bulk: true },
        );
        expect(mocks.toastError).toHaveBeenCalledWith("Deploying 1 of 2 Apps. 1 failed.");
        expect(screen.queryByText("2 Apps selected")).toBeNull();

        fireEvent.click(screen.getByRole("button", { name: "select all" }));
        await act(async () => fireEvent.click(screen.getByRole("button", { name: /Start/ })));
        expect(mocks.toastSuccess).toHaveBeenCalledWith("Started 2 Apps");

        fireEvent.click(screen.getByRole("button", { name: "select all" }));
        await act(async () => fireEvent.click(screen.getByRole("button", { name: /Stop/ })));
        expect(mocks.confirm).toHaveBeenCalledWith(expect.objectContaining({ title: "Stop 2 Apps?" }));
        expect(mocks.stopApp).toHaveBeenCalledTimes(2);

        fireEvent.click(screen.getByRole("button", { name: "select all" }));
        fireEvent.click(screen.getByRole("button", { name: "Clear selection" }));
        expect(screen.queryByRole("toolbar", { name: "Selected Apps" })).toBeNull();
    });

    it("deletes the selected Apps together after one confirmation", async () => {
        const web = createTestApp({ id: "web", name: "Web" });
        mocks.confirm.mockResolvedValue(true);
        mocks.deleteApp.mockResolvedValueOnce(undefined).mockRejectedValueOnce(new Error("refused"));
        renderTable([api, web]);
        fireEvent.click(screen.getByRole("button", { name: "select all" }));
        await act(async () => fireEvent.click(screen.getByRole("button", { name: /Delete/ })));
        expect(mocks.confirm).toHaveBeenCalledWith(
            expect.objectContaining({ title: "Delete 2 Apps?", okButton: "Delete 2 Apps", destructive: true }),
        );
        expect(mocks.deleteApp).toHaveBeenCalledWith("api");
        expect(mocks.deleteApp).toHaveBeenCalledWith("web");
        expect(mocks.toastError).toHaveBeenCalledWith("Deleted 1 of 2 Apps. 1 failed.");
        expect(screen.queryByText("API")).toBeNull();
        expect(screen.getByText("Web")).toBeTruthy();
    });
});

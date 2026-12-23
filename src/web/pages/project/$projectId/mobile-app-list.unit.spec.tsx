import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { createTestApp } from "@/__tests__/app-test.utils";
import { createTestRouter } from "@/__tests__/router-test.utils";
import type { PendingAppChange, ProjectStackSummary } from "@/shared/contracts/app/projects";
import type { AppExtendedModel } from "@/shared/model/app-extended.model";
import { useAppStatus } from "@/web/lib/states/zustand.states";
import { MobileAppList, SelectionDock } from "./mobile-app-list";
import { useAppSelectMode } from "./use-bulk-app-actions";

const mocks = vi.hoisted(() => ({
    confirm: vi.fn(),
    input: vi.fn(),
    removeActivities: vi.fn(),
    deleteApp: vi.fn(),
    deploy: vi.fn(),
    startApp: vi.fn(),
    stopApp: vi.fn(),
    toastSuccess: vi.fn(),
    toastError: vi.fn(),
    canWriteApp: vi.fn((): boolean => true),
    volumeUsage: [] as { appId: string; usedBytes: number; capacityBytes: number; isBaseVolume: boolean }[],
    ramBytes: undefined as number | undefined,
}));
vi.mock("sonner", () => ({ toast: { success: mocks.toastSuccess, error: mocks.toastError } }));
// Deleting, starting and stopping answer through the API, as do the Compute's disk and memory reports.
vi.mock("@/web/lib/api/use-api", () => ({
    useApiQuery: ({ path }: { path: string }) => ({
        data: path.includes("volumes")
            ? mocks.volumeUsage
            : mocks.ramBytes === undefined
              ? undefined
              : { ramAbsolutBytes: mocks.ramBytes },
    }),
    useApiMutation: ({ path }: { path: string }) => ({
        isPending: false,
        mutateAsync: (input: { params: { appId: string } }) => {
            if (path === "/apps/:appId") return mocks.deleteApp(input.params.appId);
            if (path === "/apps/:appId/start") return mocks.startApp(input.params.appId);
            return mocks.stopApp(input.params.appId);
        },
    }),
}));
vi.mock("@/web/lib/hooks/use-deploy-app", () => ({ useDeployApp: () => mocks.deploy }));
vi.mock("@/web/lib/permissions/use-permissions", () => ({
    usePermissions: () => ({ permissions: { canWriteApp: mocks.canWriteApp } }),
}));
vi.mock("@/web/lib/states/zustand.states", async (importOriginal) => ({
    ...(await importOriginal<object>()),
    useConfirmDialog: (select: (state: object) => unknown) => select({ openConfirmDialog: mocks.confirm }),
    useInputDialog: (select: (state: object) => unknown) => select({ openInputDialog: mocks.input }),
    useDeploymentActivity: (select: (state: object) => unknown) =>
        select({ removeActivitiesForApp: mocks.removeActivities }),
}));
vi.mock("@/web/components/custom/app-status-indicator", () => ({ default: () => null }));

const api = createTestApp({ id: "api", name: "API" });
const web = createTestApp({ id: "web", name: "Web" });

const draft = (status: string) => ({ status, updatedAt: new Date("2026-12-01T00:00:00Z") });
const stack = (overrides: Partial<ProjectStackSummary> = {}): ProjectStackSummary => ({
    id: "stack-1",
    name: "shop",
    projectId: "project-1",
    environmentId: "demo-environment",
    sourceType: "GIT",
    configurationMode: "FILE",
    lifecycleStatus: "IDLE",
    lifecycleError: null,
    drafts: [],
    deployments: [],
    members: [],
    ...overrides,
});

function List({
    apps,
    stacks = [],
    pendingChanges = [],
    onSelectApp = vi.fn(),
}: {
    apps: AppExtendedModel[];
    stacks?: ProjectStackSummary[];
    pendingChanges?: PendingAppChange[];
    onSelectApp?: (id: string) => void;
}) {
    const select = useAppSelectMode(apps, "project-1");
    return (
        <>
            {select.canSelect && !select.active && (
                <button type="button" onClick={select.begin}>
                    Select
                </button>
            )}
            <MobileAppList
                apps={apps}
                stacks={stacks}
                pendingChanges={pendingChanges}
                projectId="project-1"
                environmentId="demo-environment"
                select={select}
                onSelectApp={onSelectApp}
            />
            {select.active && <SelectionDock select={select} />}
        </>
    );
}

const card = (name: string) => screen.getByText(name).closest(".ml-card") as HTMLElement;
const pickAll = (...names: string[]) => {
    fireEvent.click(screen.getByRole("button", { name: "Select" }));
    for (const name of names) fireEvent.click(card(name));
};

beforeEach(() => {
    // A deleting App's trash lid moves unless the person asked for reduced motion.
    vi.stubGlobal(
        "matchMedia",
        vi.fn(() => ({ matches: false, addEventListener: vi.fn(), removeEventListener: vi.fn() })),
    );
    useAppStatus.setState({ appStatus: new Map(), isLoading: false });
    mocks.volumeUsage = [];
    mocks.ramBytes = undefined;
    mocks.canWriteApp.mockReturnValue(true);
});

afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
    vi.clearAllMocks();
});

describe("MobileAppList", () => {
    it("opens an App's panel on a tap, and never a deleting App's", () => {
        const onSelectApp = vi.fn();
        const gone = createTestApp({ id: "gone", name: "Gone", deletionStatus: "RUNNING" });
        render(<List apps={[api, gone]} onSelectApp={onSelectApp} />);
        fireEvent.click(card("API"));
        expect(onSelectApp).toHaveBeenCalledWith("api");
        fireEvent.click(card("Gone"));
        expect(onSelectApp).toHaveBeenCalledTimes(1);
        expect(card("Gone").tagName).toBe("DIV");
        expect(screen.getByText("Deleting…")).toBeTruthy();
    });

    it.each([
        ["what it is going through", "Deleting", { lifecycleStatus: "DELETING", deployments: [{ status: "ERROR" }] }],
        ["how its last deploy went", "Failed", { deployments: [{ status: "ERROR" }], drafts: [draft("READY")] }],
        ["how its draft stands before the first deploy", "Ready", { drafts: [draft("READY")] }],
        ["that it is a draft before Fastploy has read it", "Draft", {}],
    ])("says of a Stack %s", (_what, label, overrides) => {
        render(<List apps={[]} stacks={[stack(overrides)]} />, { wrapper: createTestRouter().wrapper });
        expect(within(card("shop")).getByText(label)).toBeTruthy();
    });

    it("says why a deletion failed", () => {
        render(
            <List
                apps={[
                    createTestApp({
                        id: "old",
                        name: "Old",
                        deletionStatus: "FAILED",
                        deletionError: "Detach the shared Volume first.\nThen retry.",
                    }),
                ]}
            />,
        );
        expect(screen.getByText("Deletion failed")).toBeTruthy();
        const alert = screen.getByText("Detach the shared Volume first.").closest(".node-alert");
        expect(alert?.getAttribute("title")).toBe("Detach the shared Volume first.\nThen retry.");
    });

    it("marks an App whose last deploy failed while it still serves, and counts Replicas only past one", () => {
        useAppStatus.getState().setAppStatus([
            { ...live("api"), deploymentStatus: "ERROR", replicas: 2, readyReplicas: 2 },
            { ...live("web"), deploymentStatus: "DEPLOYED", replicas: 1, readyReplicas: 1 },
        ]);
        render(<List apps={[api, web]} />);
        expect(card("API").querySelector(".node-alert")?.textContent).toBe("Last deploy failed");
        expect(card("API").textContent).toContain("2 Replicas");
        expect(card("Web").querySelector(".node-alert")).toBeNull();
        expect(card("Web").textContent).not.toContain("Replica");

        act(() =>
            useAppStatus
                .getState()
                .updateAppStatus({ ...live("api"), deploymentStatus: "DEPLOYING", replicas: 3, readyReplicas: 2 }),
        );
        expect(card("API").textContent).not.toContain("Replicas");
    });

    it("asks a new App without a source for one, as the canvas does, and names why an App can't deploy", () => {
        const problem = "olddb.DATABASE_URL can't be read: Configure the database TCP port in App ports.";
        render(
            <List
                apps={[api, web]}
                pendingChanges={[
                    { appId: "api", name: "API", changes: ["New App"], isNew: true },
                    { appId: "web", name: "Web", changes: [], isNew: false, problem },
                ]}
            />,
        );
        expect(card("API").textContent).toContain("Choose a source");
        expect(card("Web").querySelector(".node-alert")?.textContent).toBe(problem);
        expect(card("Web").querySelector(".node-alert")?.getAttribute("title")).toBe(problem);
    });

    it("ends a database's card with the disk it uses, or the memory an in-memory one uses while it runs", () => {
        const GB = 1024 ** 3;
        mocks.volumeUsage = [{ appId: "pg", usedBytes: 4.2 * GB, capacityBytes: 20 * GB, isBaseVolume: true }];
        mocks.ramBytes = 182 * 1024 * 1024;
        act(() => useAppStatus.getState().updateAppStatus({ ...live("redis"), readyReplicas: 1, replicas: 1 }));
        render(
            <List
                apps={[
                    createTestApp({ id: "pg", name: "Orders", appType: "POSTGRES" }),
                    createTestApp({ id: "redis", name: "Cache", appType: "REDIS", memoryLimit: 512 }),
                ]}
            />,
        );
        expect(card("Orders").textContent).toContain("4.2 GB");
        expect(card("Cache").textContent).toContain("182 MB");
    });

    it("ends a database's card with its Volumes' size, stored in MB, in GB, until the Compute reports", () => {
        const volumes = (...sizes: number[]) =>
            sizes.map((size, index) => ({ id: `v${index}`, size })) as AppExtendedModel["appVolumes"];
        render(
            <List
                apps={[
                    createTestApp({ id: "pg", name: "Orders", appType: "POSTGRES", appVolumes: volumes(10_240) }),
                    createTestApp({ id: "ch", name: "Events", appType: "CLICKHOUSE", appVolumes: volumes(20_480) }),
                    createTestApp({ id: "redis", name: "Cache", appType: "REDIS", appVolumes: volumes(200) }),
                ]}
            />,
        );
        expect(card("Orders").textContent).toContain("10 GB");
        expect(card("Events").textContent).toContain("20 GB");
        expect(card("Orders").textContent).not.toContain("10240");
        // An in-memory database's disk says nothing of how full it is.
        expect(card("Cache").textContent).not.toContain("200 MB");
    });

    it("picks Apps in select mode, with a check for the mark, and skips those it may not change", () => {
        const gone = createTestApp({ id: "gone", name: "Gone", deletionStatus: "RUNNING" });
        mocks.canWriteApp.mockImplementation(((appId: string) => appId !== "web") as never);
        render(<List apps={[api, web, gone]} />);
        pickAll("API");
        expect(card("API").getAttribute("aria-pressed")).toBe("true");
        expect(card("API").querySelector(".mark.picked")).toBeTruthy();
        expect((card("Web") as HTMLButtonElement).disabled).toBe(true);
        expect((card("Gone") as HTMLButtonElement).disabled).toBe(true);
        expect(screen.getByText("1 selected")).toBeTruthy();
        fireEvent.click(card("API"));
        expect(card("API").getAttribute("aria-pressed")).toBe("false");
        expect(screen.getByText("0 selected")).toBeTruthy();
    });

    it("asks for a typed phrase before deleting a selection that holds data", async () => {
        const db = createTestApp({ id: "db", name: "db", appType: "POSTGRES" });
        mocks.input.mockResolvedValue("delete 2 apps");
        mocks.deleteApp.mockResolvedValue(undefined);
        render(<List apps={[api, db]} />);
        pickAll("API", "db");
        await act(async () => fireEvent.click(screen.getByRole("button", { name: "Delete" })));
        expect(mocks.input).toHaveBeenCalledWith(
            expect.objectContaining({
                description: "Deletes 2 Apps, their data and domains. This can't be undone.",
                confirmationValue: "delete 2 apps",
            }),
        );
        expect(mocks.deleteApp).toHaveBeenCalledTimes(2);
        expect(mocks.confirm).not.toHaveBeenCalled();
    });

    it("deploys, starts and stops the selected Apps together", async () => {
        mocks.deploy.mockResolvedValueOnce(true).mockResolvedValueOnce(false);
        mocks.startApp.mockResolvedValue(undefined);
        mocks.stopApp.mockResolvedValue(undefined);
        mocks.confirm.mockResolvedValue(true);
        const failed = createTestApp({ id: "old", name: "Old", deletionStatus: "RUNNING" });
        render(<List apps={[api, web, failed]} />);
        pickAll("API", "Web", "Old");
        expect(screen.getByText("2 selected")).toBeTruthy();
        await act(async () => fireEvent.click(screen.getByRole("button", { name: "Deploy" })));
        expect(mocks.deploy).toHaveBeenCalledWith(
            {
                id: "api",
                name: "API",
                projectId: "project-1",
                environmentId: "demo-environment",
                projectName: "Demo Project",
            },
            false,
            { bulk: true },
        );
        expect(mocks.deploy).toHaveBeenCalledTimes(2);
        expect(mocks.toastError).toHaveBeenCalledWith("Deploying 1 of 2 Apps. 1 failed.");
        expect(screen.queryByRole("toolbar", { name: "Selected Apps" })).toBeNull();

        pickAll("API", "Web");
        await act(async () => fireEvent.click(screen.getByRole("button", { name: "Start" })));
        expect(mocks.toastSuccess).toHaveBeenCalledWith("Started 2 Apps");

        mocks.confirm.mockResolvedValueOnce(false);
        pickAll("API", "Web");
        await act(async () => fireEvent.click(screen.getByRole("button", { name: "Stop" })));
        expect(mocks.stopApp).not.toHaveBeenCalled();
        await act(async () => fireEvent.click(screen.getByRole("button", { name: "Stop" })));
        expect(mocks.confirm).toHaveBeenCalledWith(
            expect.objectContaining({ title: "Stop 2 Apps?", destructive: true }),
        );
        expect(mocks.stopApp).toHaveBeenCalledTimes(2);
        expect(mocks.toastSuccess).toHaveBeenCalledWith("Stopped 2 Apps");

        pickAll("API");
        fireEvent.click(screen.getByRole("button", { name: "Clear selection" }));
        expect(screen.queryByRole("toolbar", { name: "Selected Apps" })).toBeNull();
        expect(card("API").hasAttribute("aria-pressed")).toBe(false);
    });

    it("deletes the selected Apps together after one confirmation", async () => {
        mocks.confirm.mockResolvedValue(true);
        mocks.deleteApp.mockResolvedValueOnce(undefined).mockRejectedValueOnce(new Error("refused"));
        render(<List apps={[api, web]} />);
        pickAll("API", "Web");
        await act(async () => fireEvent.click(screen.getByRole("button", { name: "Delete" })));
        expect(mocks.confirm).toHaveBeenCalledWith(
            expect.objectContaining({ title: "Delete 2 Apps?", okButton: "Delete 2 Apps", destructive: true }),
        );
        expect(mocks.deleteApp).toHaveBeenCalledWith("api");
        expect(mocks.deleteApp).toHaveBeenCalledWith("web");
        expect(mocks.removeActivities).toHaveBeenCalledWith("api");
        expect(mocks.removeActivities).not.toHaveBeenCalledWith("web");
        expect(mocks.toastError).toHaveBeenCalledWith("Deleted 1 of 2 Apps. 1 failed.");
        expect(screen.queryByText("API")).toBeNull();
        expect(screen.getByText("Web")).toBeTruthy();
    });
});

function live(appId: string) {
    return {
        appId,
        appName: appId,
        projectId: "project-1",
        projectName: "Demo Project",
        environmentId: "demo-environment",
        deploymentStatus: "DEPLOYED" as const,
        hasDeployment: true,
    };
}

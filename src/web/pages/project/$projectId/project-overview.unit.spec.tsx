import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import type { ReactNode } from "react";
import { createTestApp } from "@/__tests__/app-test.utils";
import { createTestRouter } from "@/__tests__/router-test.utils";
import type { PendingAppChange } from "@/shared/contracts/app/projects";
import type { DeploymentStatus } from "@/shared/model/deployment-info.model";
import { TooltipProvider } from "@/web/components/ui/tooltip";
import { useAppStatus, useConfirmDialog } from "@/web/lib/states/zustand.states";
import { useNewMenuLink } from "./new-menu";
import ProjectOverview from "./project-overview";
import { PANEL_MIN, panelRightInset, panelWidth } from "./project-overview.utils";

const mocks = vi.hoisted(() => ({
    search: new URLSearchParams(),
    toastError: vi.fn(),
    canCreate: true,
    resize: undefined as undefined | ((entries: { contentRect: { width: number } }[]) => void),
}));

type GraphProps = {
    rightInset: number;
    children?: ReactNode;
    dock?: ReactNode;
    onSelectApp: (appId?: string) => void;
    onOpenDeployment: (appId: string, deploymentId?: string) => void;
    onAimAtApp: (appId: string) => void;
    onAppContextMenu: (appId: string, position: { x: number; y: number }) => void;
};

let routing = createTestRouter();
vi.mock("sonner", () => ({ toast: { error: mocks.toastError } }));
vi.mock("@/web/lib/permissions/use-permissions", () => ({
    usePermissions: () => ({ permissions: { canCreateApp: () => mocks.canCreate } }),
}));
// The select mode's batch actions have their own specs with the phone list; here it only begins and ends.
vi.mock("./use-bulk-app-actions", async () => {
    const { useState } = await import("react");
    return {
        useAppSelectMode: (apps: unknown[]) => {
            const [active, setActive] = useState(false);
            return {
                active,
                visible: apps,
                canSelect: true,
                canPick: () => true,
                isPicked: () => false,
                selected: [],
                pending: false,
                begin: () => setActive(true),
                end: () => setActive(false),
                toggle: vi.fn(),
            };
        },
    };
});
vi.mock("./project-network-graph", () => ({
    default: function Graph({ rightInset, children, dock, ...on }: GraphProps) {
        return (
            <div>
                <span>inset {rightInset}</span>
                <button type="button" onFocus={() => on.onAimAtApp("api")} onClick={() => on.onSelectApp("api")}>
                    select api
                </button>
                <button type="button" onClick={() => on.onSelectApp()}>
                    empty canvas
                </button>
                <button type="button" onClick={() => on.onOpenDeployment("api", "failed")}>
                    failed api
                </button>
                <button type="button" onClick={() => on.onAppContextMenu("api", { x: 4, y: 8 })}>
                    right-click api
                </button>
                {dock}
                {children}
            </div>
        );
    },
}));
vi.mock("@/web/components/custom/app-node-logo", () => ({ AppNodeLogo: () => null }));
vi.mock("@/web/components/custom/app-status-indicator", () => ({ default: () => null }));
vi.mock("../app/$appId/app-action-buttons", () => ({
    default: ({ emphasis }: { emphasis: string }) => <span>panel deploy {emphasis}</span>,
    AppContextMenu: ({ onOpenApp, onClose, onDeleted }: Record<string, () => void>) => (
        <div>
            <button type="button" onClick={onOpenApp}>
                menu open
            </button>
            <button type="button" onClick={onDeleted}>
                menu deleted
            </button>
            <button type="button" onClick={onClose}>
                menu close
            </button>
        </div>
    ),
}));
vi.mock("./project-deploy-bar", () => ({
    default: ({ onOpenDeployment }: { onOpenDeployment: (appId: string, deploymentId?: string) => void }) => (
        <>
            <button type="button" onClick={() => onOpenDeployment("api", "release")}>
                open release
            </button>
            <button type="button" onClick={() => onOpenDeployment("api")}>
                open deployments
            </button>
        </>
    ),
}));
vi.mock("./stacks/stack-setup", () => ({
    default: ({ initialYaml, onImported }: { initialYaml: string; onImported: () => void }) => (
        <div>
            <p>setup yaml: {initialYaml}</p>
            <button type="button" onClick={onImported}>
                finish import
            </button>
        </div>
    ),
}));

const api = createTestApp({ id: "api", name: "API" });

/** The canvas's New menu, reduced to the link it opens at and its dismissal. */
function NewMenu() {
    const link = useNewMenuLink();
    return link ? (
        <button type="button" onClick={link.forget}>
            dismiss New at {link.page}
        </button>
    ) : (
        <button type="button">New</button>
    );
}

const stack = {
    id: "stack",
    name: "shop",
    projectId: "project",
    environmentId: "env",
    sourceType: "INLINE",
    configurationMode: "IMPORTED",
    lifecycleStatus: "IDLE",
    lifecycleError: null,
    drafts: [],
    deployments: [],
    members: [],
};

const setLive = (live: { deploymentStatus: DeploymentStatus; deploymentId: string }) =>
    act(() =>
        useAppStatus.getState().updateAppStatus({
            appId: "api",
            appName: "API",
            projectId: "project",
            projectName: "Shop",
            environmentId: "env",
            hasDeployment: true,
            ...live,
        }),
    );

type OverviewProps = {
    selectedAppId?: string;
    createActions?: ReactNode;
    apps?: (typeof api)[];
    stacks?: (typeof stack)[];
    pendingChanges?: PendingAppChange[];
};

function renderOverview(props: OverviewProps = {}) {
    const query = mocks.search.toString();
    routing = createTestRouter(
        `/project/env${props.selectedAppId ? `/${props.selectedAppId}` : ""}${query ? `?${query}` : ""}`,
    );
    // The page the test router would load has no route here: each navigation only has to be asked for.
    routing.navigate.mockResolvedValue(undefined);
    return render(<TooltipProvider>{overview(props)}</TooltipProvider>, { wrapper: routing.wrapper });
}

function overview(props: OverviewProps) {
    return (
        <ProjectOverview
            apps={[api]}
            connections={[]}
            pendingChanges={[]}
            stacks={[stack]}
            projectId="project"
            projectName="Shop"
            environmentId="env"
            environmentName="Production"
            githubInstallations={[]}
            environmentSwitcher={<span>environments</span>}
            createActions={<button type="button">New</button>}
            appContent={<p>api settings</p>}
            {...props}
        />
    );
}

beforeEach(() => {
    mocks.search = new URLSearchParams();
    mocks.canCreate = true;
    vi.stubGlobal(
        "ResizeObserver",
        class {
            constructor(callback: typeof mocks.resize) {
                mocks.resize = callback;
            }
            observe() {}
            disconnect() {}
        },
    );
    window.history.replaceState(null, "", "/project/env");
});

afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    mocks.toastError.mockClear();
    useAppStatus.setState({ appStatus: new Map() });
});

describe("panelRightInset", () => {
    it("reserves the panel's width beside wide canvases only", () => {
        expect(panelRightInset(false, 1400)).toBe(0);
        expect(panelRightInset(true, 700)).toBe(0);
        // 680 px where there is room, else what leaves the canvas 400 px, never under 560; plus the 8 px inset.
        expect(panelRightInset(true, 1000)).toBe(608);
        expect(panelRightInset(true, 1200)).toBe(688);
        expect(panelRightInset(true, 2000)).toBe(688);
        expect(panelRightInset(true, 2000, 900)).toBe(908);
    });
});

describe("panelWidth", () => {
    it("keeps the width the person chose, between the narrowest panel and the canvas it leaves showing", () => {
        expect(panelWidth(1400, 800)).toBe(800);
        expect(panelWidth(1400, 100)).toBe(PANEL_MIN);
        expect(panelWidth(1400, 5000)).toBe(1320);
        expect(panelWidth(500, 0)).toBe(PANEL_MIN);
    });
});

describe("ProjectOverview", () => {
    it("opens Apps and their deploys from the canvas, and shows the environment switcher in the breadcrumbs", async () => {
        const slot = document.createElement("div");
        slot.id = "breadcrumb-slot";
        const actions = document.createElement("div");
        actions.id = "topbar-actions-slot";
        document.body.append(slot, actions);
        mocks.search = new URLSearchParams("logs=old&q=web");
        renderOverview();
        await waitFor(() => expect(slot.textContent).toBe("/environments"));
        fireEvent.click(await screen.findByRole("button", { name: "select api" }));
        expect(routing.navigate).toHaveBeenLastCalledWith(
            expect.objectContaining({ href: "/project/env/api?q=web", resetScroll: false }),
        );
        fireEvent.click(screen.getByRole("button", { name: "open release" }));
        expect(routing.navigate).toHaveBeenLastCalledWith(
            expect.objectContaining({
                href: "/project/env/api/deployments?logs=release",
                resetScroll: false,
            }),
        );
        fireEvent.click(screen.getByRole("button", { name: "open deployments" }));
        expect(routing.navigate).toHaveBeenLastCalledWith(
            expect.objectContaining({
                href: "/project/env/api/deployments",
                resetScroll: false,
            }),
        );
        slot.remove();
        actions.remove();
    });

    it.each(["PENDING", "BUILDING", "DEPLOYING"] as const)(
        "opens an App that is %s at its deploy's log, from its card and its menu, also over another tab",
        (deploymentStatus) => {
            setLive({ deploymentStatus, deploymentId: "release" });
            const atItsLog = expect.objectContaining({ href: "/project/env/api/deployments?logs=release" });
            for (const selectedAppId of [undefined, "api"]) {
                renderOverview({ selectedAppId });
                fireEvent.click(screen.getByRole("button", { name: "select api" }));
                expect(routing.navigate).toHaveBeenLastCalledWith(atItsLog);
                fireEvent.click(screen.getByRole("button", { name: "right-click api" }));
                fireEvent.click(screen.getByRole("button", { name: "menu open" }));
                expect(routing.navigate).toHaveBeenCalledTimes(2);
                expect(routing.navigate).toHaveBeenLastCalledWith(atItsLog);
                cleanup();
            }
        },
    );

    it("opens an App whose deploy failed on its Overview, and leaves an open one on its tab", () => {
        setLive({ deploymentStatus: "ERROR", deploymentId: "release" });
        renderOverview();
        fireEvent.click(screen.getByRole("button", { name: "select api" }));
        expect(routing.navigate).toHaveBeenLastCalledWith(expect.objectContaining({ href: "/project/env/api" }));
        cleanup();

        renderOverview({ selectedAppId: "api" });
        fireEvent.click(screen.getByRole("button", { name: "select api" }));
        expect(routing.navigate).not.toHaveBeenCalled();
        fireEvent.click(screen.getByRole("button", { name: "empty canvas" }));
        expect(routing.navigate).toHaveBeenLastCalledWith(expect.objectContaining({ href: "/project/env" }));
    });

    it("starts an App's reads while someone aims at it", () => {
        renderOverview();
        const preload = vi.spyOn(routing.router, "preloadRoute").mockResolvedValue(undefined);
        fireEvent.focus(screen.getByRole("button", { name: "select api" }));
        expect(preload).toHaveBeenCalledExactlyOnceWith({ to: "/project/env/api", href: "/project/env/api" });
    });

    it("shows the open App's settings beside the canvas and closes them with the button or Escape", async () => {
        mocks.search = new URLSearchParams();
        renderOverview({ selectedAppId: "api" });
        expect(screen.getByRole("region", { name: "API settings" })).toBeTruthy();
        expect(screen.getByText("api settings")).toBeTruthy();
        act(() => mocks.resize?.([{ contentRect: { width: 1000 } }]));
        expect(screen.getByText("inset 608")).toBeTruthy();
        expect(screen.queryByRole("link", { name: "Open full page" })).toBeNull();

        // Its left edge resizes it from the keyboard, within the canvas it leaves showing, and remembers the width.
        const edge = screen.getByRole("separator", { name: "Resize panel" });
        expect(edge.getAttribute("aria-valuenow")).toBe("600");
        fireEvent.keyDown(edge, { key: "ArrowLeft" });
        expect(edge.getAttribute("aria-valuenow")).toBe("616");
        expect(screen.getByText("inset 624")).toBeTruthy();
        expect(document.cookie).toContain("fp-panel-width=616");
        fireEvent.keyDown(edge, { key: "ArrowRight" });
        expect(edge.getAttribute("aria-valuenow")).toBe("600");
        // A drag moves the panel alone until it ends, so the canvas lays itself out once.
        edge.setPointerCapture = vi.fn();
        const canvas = screen.getByRole("region", { name: "Project canvas and App settings" });
        canvas.getBoundingClientRect = () => ({ right: 1000 }) as DOMRect;
        const drawn = () => canvas.style.getPropertyValue("--sp-w");
        fireEvent.pointerDown(edge, { pointerId: 1, button: 0 });
        fireEvent.pointerMove(edge, { clientX: 292 });
        expect(drawn()).toBe("700px");
        expect(screen.getByText("inset 608")).toBeTruthy();
        fireEvent.pointerCancel(edge);
        expect(drawn()).toBe("600px");
        fireEvent.pointerMove(edge, { clientX: 200 });
        expect(drawn()).toBe("600px");
        fireEvent.pointerDown(edge, { pointerId: 1, button: 0 });
        fireEvent.pointerMove(edge, { clientX: 292 });
        fireEvent.pointerUp(edge);
        expect(screen.getByText("inset 708")).toBeTruthy();
        expect(document.cookie).toContain("fp-panel-width=700");
        // Home and End reach its bounds, and a double-click its first width.
        fireEvent.keyDown(edge, { key: "Home" });
        expect(edge.getAttribute("aria-valuenow")).toBe(edge.getAttribute("aria-valuemin"));
        fireEvent.keyDown(edge, { key: "End" });
        expect(edge.getAttribute("aria-valuenow")).toBe("920");
        expect(edge.getAttribute("aria-valuemax")).toBe("920");
        fireEvent.doubleClick(edge);
        expect(edge.getAttribute("aria-valuenow")).toBe("600");
        // biome-ignore lint/suspicious/noDocumentCookie: clears the width this test remembered.
        document.cookie = "fp-panel-width=; path=/; max-age=0";

        fireEvent.click(screen.getByRole("button", { name: "select api" }));
        expect(routing.navigate).not.toHaveBeenCalled();
        fireEvent.click(screen.getByRole("button", { name: "Close App panel" }));
        expect(routing.navigate).toHaveBeenLastCalledWith(
            expect.objectContaining({ href: "/project/env", resetScroll: false }),
        );

        // The test's page never changes its own props, so the panel returns once the navigation settles.
        await screen.findByRole("region", { name: "API settings" });
        routing.navigate.mockClear();
        const dialog = document.createElement("div");
        dialog.setAttribute("role", "dialog");
        document.body.append(dialog);
        fireEvent.keyDown(window, { key: "Escape" });
        expect(routing.navigate).not.toHaveBeenCalled();
        dialog.remove();
        fireEvent.keyDown(window, { key: "Enter" });
        expect(routing.navigate).not.toHaveBeenCalled();
        // The panel's Escape listener is attached by an effect after the panel returned: press until it is there.
        await waitFor(() => {
            fireEvent.keyDown(window, { key: "Escape" });
            expect(routing.navigate).toHaveBeenCalledWith(
                expect.objectContaining({ href: "/project/env", resetScroll: false }),
            );
        });
    });

    it("asks before closing the panel over unsaved edits, and closes once they are discarded", async () => {
        const answer = Promise.withResolvers<boolean>();
        const { openConfirmDialog } = useConfirmDialog.getState();
        mocks.search = new URLSearchParams();
        renderOverview({ selectedAppId: "api" });
        const edited = document.createElement("div");
        edited.setAttribute("data-unsaved-changes", "");
        document.body.append(edited);

        // A deploy of the App the panel shows opens in another of its tabs, which takes the edits too.
        useConfirmDialog.setState({ openConfirmDialog: () => Promise.resolve(false) });
        fireEvent.click(screen.getByRole("button", { name: "failed api" }));
        await act(async () => {});
        expect(routing.navigate).not.toHaveBeenCalled();

        useConfirmDialog.setState({ openConfirmDialog: () => answer.promise });
        fireEvent.click(screen.getByRole("button", { name: "Close App panel" }));
        expect(routing.navigate).not.toHaveBeenCalled();
        answer.resolve(true);
        await waitFor(() =>
            expect(routing.navigate).toHaveBeenLastCalledWith(
                expect.objectContaining({ href: "/project/env", resetScroll: false }),
            ),
        );

        edited.remove();
        useConfirmDialog.setState({ openConfirmDialog });
    });

    it("drives the App context menu from the canvas", () => {
        renderOverview({ selectedAppId: "api" });
        fireEvent.click(screen.getByRole("button", { name: "right-click api" }));
        fireEvent.click(screen.getByRole("button", { name: "menu deleted" }));
        expect(routing.navigate).toHaveBeenLastCalledWith(
            expect.objectContaining({ href: "/project/env", resetScroll: false }),
        );
        fireEvent.click(screen.getByRole("button", { name: "menu close" }));
        expect(screen.queryByRole("button", { name: "menu open" })).toBeNull();

        cleanup();
        renderOverview();
        fireEvent.click(screen.getByRole("button", { name: "right-click api" }));
        fireEvent.click(screen.getByRole("button", { name: "menu deleted" }));
        expect(routing.navigate).not.toHaveBeenCalled();
        fireEvent.click(screen.getByRole("button", { name: "menu open" }));
        expect(routing.navigate).toHaveBeenCalledWith(
            expect.objectContaining({ href: "/project/env/api", resetScroll: false }),
        );
    });

    it("shows the Compose import panel from the URL and closes it", () => {
        mocks.search = new URLSearchParams("import=compose");
        window.history.replaceState(null, "", "/project/env?import=compose&view=list");
        renderOverview();
        expect(screen.getByRole("region", { name: "Import Compose" })).toBeTruthy();
        fireEvent.keyDown(window, { key: "Escape" });
        expect(window.location.search).toBe("?view=list");
        window.history.replaceState(null, "", "/project/env?import=compose");
        fireEvent.click(screen.getByRole("button", { name: "Close Compose import" }));
        expect(window.location.search).toBe("");
    });

    it("opens New on its fastploy.yaml page from a ?new=file link, and drops the link once it is dismissed", () => {
        mocks.search = new URLSearchParams("new=file&view=list");
        renderOverview({ createActions: <NewMenu /> });
        fireEvent.click(screen.getByRole("button", { name: "dismiss New at file" }));
        expect(routing.navigate).toHaveBeenCalledExactlyOnceWith({
            href: "/project/env?view=list",
            replace: true,
            resetScroll: false,
        });
        cleanup();

        mocks.search = new URLSearchParams("new=project");
        renderOverview({ createActions: <NewMenu /> });
        expect(screen.getByRole("button", { name: "New" })).toBeTruthy();
    });

    it("opens the Compose import from a ?new=compose link, for people who may add Apps, and drops it on close", () => {
        mocks.search = new URLSearchParams("new=compose");
        window.history.replaceState(null, "", "/project/env?new=compose&view=list");
        renderOverview();
        expect(screen.getByRole("region", { name: "Import Compose" })).toBeTruthy();
        fireEvent.click(screen.getByRole("button", { name: "Close Compose import" }));
        expect(window.location.search).toBe("?view=list");
        cleanup();

        mocks.canCreate = false;
        renderOverview();
        expect(screen.queryByRole("region", { name: "Import Compose" })).toBeNull();
    });

    it("keeps one orange Deploy: the bar's while changes are staged, the panel's on a phone, where the bar hides it", () => {
        const pendingChanges = [{ appId: "api", name: "api", changes: ["Variables"], isNew: false }];
        renderOverview({ selectedAppId: "api", pendingChanges });
        expect(screen.getByText("panel deploy secondary")).toBeTruthy();
        cleanup();
        renderOverview({ selectedAppId: "api" });
        expect(screen.getByText("panel deploy primary")).toBeTruthy();
        cleanup();
        vi.stubGlobal(
            "matchMedia",
            vi.fn(() => ({ matches: true, addEventListener: vi.fn(), removeEventListener: vi.fn() })),
        );
        renderOverview({ selectedAppId: "api", pendingChanges });
        expect(screen.getByText("panel deploy primary")).toBeTruthy();
    });

    it("lists the Apps as cards on a phone, with the canvas a tap away, and only the canvas on a wider screen", () => {
        renderOverview();
        expect(screen.queryByRole("radio", { name: "List" })).toBeNull();
        expect(screen.getByRole("button", { name: "select api" })).toBeTruthy();
        cleanup();
        vi.stubGlobal(
            "matchMedia",
            vi.fn(() => ({ matches: true, addEventListener: vi.fn(), removeEventListener: vi.fn() })),
        );
        try {
            renderOverview();
            expect((screen.getByRole("radio", { name: "List" }) as HTMLInputElement).checked).toBe(true);
            expect(screen.queryByRole("button", { name: "select api" })).toBeNull();
            fireEvent.click(screen.getByRole("button", { name: /API/ }));
            expect(routing.navigate).toHaveBeenLastCalledWith(
                expect.objectContaining({ href: "/project/env/api", resetScroll: false }),
            );
            // Select trades New for the selection's bar, and closing it brings New back.
            expect(document.querySelector(".canvas-fab")).not.toBeNull();
            fireEvent.click(screen.getByRole("button", { name: "Select" }));
            expect(screen.getByRole("toolbar", { name: "Selected Apps" })).toBeTruthy();
            expect(document.querySelector(".canvas-fab")).toBeNull();
            expect(screen.queryByRole("button", { name: "Select" })).toBeNull();
            fireEvent.click(screen.getByRole("button", { name: "Clear selection" }));
            expect(screen.queryByRole("toolbar", { name: "Selected Apps" })).toBeNull();
            expect(document.querySelector(".canvas-fab")).not.toBeNull();
            fireEvent.click(screen.getByRole("radio", { name: "Canvas" }));
            expect(screen.getByRole("button", { name: "select api" })).toBeTruthy();
            expect(screen.queryByRole("button", { name: "Select" })).toBeNull();
        } finally {
            vi.unstubAllGlobals();
        }
    });

    it("shows a phone the canvas's ways to start in an empty Environment, with no list to switch to", () => {
        vi.stubGlobal(
            "matchMedia",
            vi.fn(() => ({ matches: true, addEventListener: vi.fn(), removeEventListener: vi.fn() })),
        );
        try {
            renderOverview({ apps: [], stacks: [] });
            expect(screen.getByRole("heading", { name: "Put something in Production" })).toBeTruthy();
            expect(screen.queryByRole("radio", { name: "List" })).toBeNull();
            expect(document.querySelector(".canvas-fab")).not.toBeNull();
        } finally {
            vi.unstubAllGlobals();
        }
    });

    it("invites the first App on an empty canvas with four ways to start, and keeps New in the dock", () => {
        renderOverview({ apps: [] });
        expect(screen.getByRole("heading", { name: "Put something in Production" })).toBeTruthy();
        expect(screen.getByRole("link", { name: "fastploy.yaml" }).getAttribute("href")).toBe("/docs/fastploy-yaml");
        for (const start of ["From a GitHub repo", "A database", "A container image", "Import Compose"])
            expect(screen.getByRole("button", { name: new RegExp(`^${start} `) })).toBeTruthy();
        expect(screen.getAllByRole("button", { name: "New" })).toHaveLength(1);
    });

    it("imports a dropped Compose file and rejects other files", async () => {
        const { container } = renderOverview();
        const canvas = container.querySelector("section") as HTMLElement;
        fireEvent.dragOver(canvas, { dataTransfer: { types: ["Files"] } });
        expect(screen.getByText("Drop the Compose file to import it")).toBeTruthy();
        fireEvent.dragLeave(canvas, { relatedTarget: null });
        expect(screen.queryByText("Drop the Compose file to import it")).toBeNull();

        fireEvent.drop(canvas, { dataTransfer: { files: [new File(["x"], "notes.txt")] } });
        expect(mocks.toastError).toHaveBeenCalledWith("Choose a YAML file smaller than 256 KB.");

        const yaml = new File(["services: {}"], "compose.yaml");
        await act(async () => fireEvent.drop(canvas, { dataTransfer: { files: [yaml] } }));
        await waitFor(() => expect(window.location.search).toBe("?import=compose"));

        const unreadable = new File(["x"], "broken.yml");
        unreadable.text = () => Promise.reject(new Error("unreadable"));
        await act(async () => fireEvent.drop(canvas, { dataTransfer: { files: [unreadable] } }));
        await waitFor(() => expect(mocks.toastError).toHaveBeenCalledWith("Could not read the Compose file."));
    });

    it("ignores drops from people who cannot create Apps", () => {
        mocks.canCreate = false;
        const { container } = renderOverview();
        const canvas = container.querySelector("section") as HTMLElement;
        fireEvent.dragOver(canvas, { dataTransfer: { types: ["Files"] } });
        expect(screen.queryByText("Drop the Compose file to import it")).toBeNull();
        fireEvent.drop(canvas, { dataTransfer: { files: [new File(["x"], "notes.txt")] } });
        expect(mocks.toastError).not.toHaveBeenCalled();
    });
});

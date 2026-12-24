import {
    IconArrowsMaximize,
    IconArrowsMinimize,
    IconBrandGithubFilled,
    IconStack2Filled,
    IconX,
} from "@tabler/icons-react";
import { useLocation, useNavigate, useRouter } from "@tanstack/react-router";
import {
    type ComponentProps,
    type CSSProperties,
    createContext,
    type DragEvent,
    lazy,
    type ReactNode,
    type RefObject,
    Suspense,
    useCallback,
    useContext,
    useEffect,
    useEffectEvent,
    useLayoutEffect,
    useMemo,
    useOptimistic,
    useRef,
    useState,
    useTransition,
} from "react";
import { toast } from "sonner";
import type { PendingAppChange, ProjectStackSummary } from "@/shared/contracts/app/projects";
import type { AppExtendedModel } from "@/shared/model/app-extended.model";
import type { GitHubInstallationViewModel } from "@/shared/model/github-app.model";
import { CatchUtils } from "@/shared/utils/catch.utils";
import { appPath, type EnvironmentRef, environmentPath } from "@/shared/utils/dashboard-paths.utils";
import AppStatusIndicator from "@/web/components/custom/app-status-indicator";
import { isCanvasKey } from "@/web/components/custom/graph-controls.utils";
import { ProductIcon } from "@/web/components/custom/product-icons";
import { CanvasSkeleton } from "@/web/components/custom/route-skeleton";
import { confirmDiscardUnsavedChanges, hasUnsavedChanges } from "@/web/components/custom/settings-form-group.utils";
import { Button } from "@/web/components/ui/button";
import { Kbd } from "@/web/components/ui/kbd";
import { Link } from "@/web/components/ui/link";
import { Loader } from "@/web/components/ui/loader";
import { SegmentedControl, SegmentedControlItem } from "@/web/components/ui/segmented-control";
import { Skeleton } from "@/web/components/ui/skeleton";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/web/components/ui/tooltip";
import { usePhoneScreen } from "@/web/lib/hooks/use-project-route";
import { useResizeHandle } from "@/web/lib/hooks/use-resize-handle";
import { useSearchParams } from "@/web/lib/hooks/use-search-params";
import { usePermissions } from "@/web/lib/permissions/use-permissions";
import { CanvasPanelContext } from "@/web/lib/states/canvas-panel.context";
import { useAppStatus } from "@/web/lib/states/zustand.states";
import { appState } from "@/web/lib/utils/app-state.utils";
import { documentCookies, rememberPref } from "@/web/lib/utils/browser-prefs.utils";
import { cn } from "@/web/lib/utils/utils";
import { BREADCRUMB_SLOT_ID, TOPBAR_ACTIONS_SLOT_ID } from "@/web/shell/breadcrumbs-generator";
import { SlotPortal } from "@/web/shell/slot-portal";
import AppActionButtons, { AppContextMenu } from "../app/$appId/app-action-buttons";
import { ENVIRONMENT_TOOLS_SLOT_ID } from "./environment-switcher";
import { MobileAppList, SelectionDock } from "./mobile-app-list";
import { type NewMenuLink, type NewMenuPage, NewMenuProvider, useNewMenuHost, useOpenNewMenu } from "./new-menu";
import { NodeMark } from "./node-mark";
import ProjectDeployBar from "./project-deploy-bar";
import { PANEL_INSET, PANEL_MIN, PANEL_WIDTH_COOKIE, panelRightInset, panelWidth } from "./project-overview.utils";
import StackSetup from "./stacks/stack-setup";
import { type AppSelectMode, useAppSelectMode } from "./use-bulk-app-actions";

// The canvas's route starts loading this code too (router.tsx), so a switch to a Project draws its canvas once.
const LazyProjectNetworkGraph = lazy(() => import("./project-network-graph"));

function ProjectNetworkGraph(props: ComponentProps<typeof LazyProjectNetworkGraph>) {
    return (
        <Suspense fallback={<CanvasSkeleton />}>
            <LazyProjectNetworkGraph {...props} />
        </Suspense>
    );
}

interface ProjectOverviewProps {
    apps: AppExtendedModel[];
    connections: { source: string; target: string }[];
    pendingChanges: PendingAppChange[];
    projectId: string;
    projectName: string;
    environmentId: string;
    environmentName: string;
    stacks: ProjectStackSummary[];
    selectedAppId?: string;
    githubInstallations: GitHubInstallationViewModel[];
    environmentSwitcher: ReactNode;
    createActions: ReactNode;
    appContent: ReactNode;
}

/** A phone lists the Apps, where a canvas is hard to use, and switches to the canvas on request; a wider screen shows the canvas. */
function useProjectView() {
    const phone = usePhoneScreen();
    const [phoneView, setPhoneView] = useState<"list" | "canvas">("list");
    return { view: phone ? phoneView : "canvas", phone, setPhoneView } as const;
}

type ProjectView = ReturnType<typeof useProjectView>;

/** Escape that no open dialog or menu has claimed. */
function isUnclaimedEscape(event: KeyboardEvent) {
    return (
        event.key === "Escape" &&
        !event.defaultPrevented &&
        !document.querySelector('[role="dialog"], [role="alertdialog"], [data-state="open"][role="menu"]')
    );
}

/**
 * Which App the panel shows, and navigation to it. The panel opens on click; the server-rendered
 * settings follow when the navigation lands.
 */
function useAppSelection(selectedAppId: string | undefined, environment: EnvironmentRef) {
    const router = useRouter();
    const routerNavigate = useNavigate();
    const searchParams = useSearchParams();
    const [pending, startTransition] = useTransition();
    const [shownAppId, setShownAppId] = useOptimistic(selectedAppId);
    const navigate = useCallback(
        (appId: string | undefined, path: string, query: URLSearchParams) =>
            startTransition(async () => {
                setShownAppId(appId);
                await routerNavigate({ href: `${path}${query.size ? `?${query}` : ""}`, resetScroll: false });
            }),
        [setShownAppId, routerNavigate],
    );
    const { projectId, environmentId } = environment;
    const selectApp = useCallback(
        (appId?: string) => {
            if (appId === shownAppId) return;
            const query = new URLSearchParams(searchParams.toString());
            for (const key of ["deploymentId", "logs"]) query.delete(key);
            const path = appId
                ? appPath({ projectId, environmentId, appId })
                : environmentPath({ projectId, environmentId });
            // Closing the panel or opening another App leaves this App's unsaved edits behind.
            afterDiscardConfirmed(() => navigate(appId, path, query));
        },
        [shownAppId, searchParams, projectId, environmentId, navigate],
    );
    /** Starts the App's reads while someone aims at it, as a link to a page does, so its panel opens with its data. */
    const preloadApp = useCallback(
        (appId: string) => {
            const path = appPath({ projectId, environmentId, appId });
            CatchUtils.detach(router.preloadRoute({ to: path, href: path }), "Loading an App ahead");
        },
        [router, projectId, environmentId],
    );
    /** Opens an App's Deployments in the panel, at one deploy's log when given. */
    const openDeployment = useCallback(
        (appId: string, deploymentId?: string) => {
            const query = new URLSearchParams(window.location.search);
            if (deploymentId) query.set("logs", deploymentId);
            else query.delete("logs");
            const path = appPath({ projectId, environmentId, appId, tab: "deployments" });
            // Also within the open App: only the open tab is mounted, so its unsaved edits go with it.
            afterDiscardConfirmed(() => navigate(appId, path, query));
        },
        [projectId, environmentId, navigate],
    );
    /**
     * Opens an App from its card: at its deploy's log while one runs, as that is what it is doing, else its Overview.
     * Without an App, closes the panel.
     */
    const openApp = useCallback(
        (appId?: string) => {
            const live = appId ? useAppStatus.getState().appStatus.get(appId) : undefined;
            if (appId && appState(live?.deploymentStatus) === "busy") openDeployment(appId, live?.deploymentId);
            else selectApp(appId);
        },
        [openDeployment, selectApp],
    );
    return { pending, shownAppId, selectedAppId, selectApp, openApp, preloadApp, openDeployment };
}

type AppSelection = ReturnType<typeof useAppSelection>;

/**
 * The Compose import panel, open while the URL says `import=compose`, or `new=compose` as the ⌘K palette's Import
 * Compose links it. Dropping a YAML file on the canvas opens it with the file's contents.
 */
function useComposeImport(canCreate: boolean) {
    const pathname = useLocation({ select: (location) => location.pathname });
    const searchParams = useSearchParams();
    const [droppedYaml, setDroppedYaml] = useState("");
    const [dragging, setDragging] = useState(false);
    const importing = (searchParams.get("import") === "compose" || searchParams.get("new") === "compose") && canCreate;
    const closeImport = useCallback(() => {
        const query = new URLSearchParams(window.location.search);
        query.delete("import");
        if (query.get("new") === "compose") query.delete("new");
        const rest = query.toString();
        window.history.replaceState(null, "", rest ? `${pathname}?${rest}` : pathname);
        setDroppedYaml("");
    }, [pathname]);
    const readFile = (file: File) => {
        if (!/\.ya?ml$/i.test(file.name) || file.size > 256_000) {
            toast.error("Choose a YAML file smaller than 256 KB.");
            return;
        }
        void file
            .text()
            .then((yaml) => {
                setDroppedYaml(yaml);
                const query = new URLSearchParams(window.location.search);
                query.set("import", "compose");
                window.history.pushState(null, "", `${pathname}?${query}`);
            })
            .catch(() => toast.error("Could not read the Compose file."));
    };
    const dropHandlers = {
        onDragOver: (event: DragEvent<HTMLElement>) => {
            if (!canCreate || !event.dataTransfer.types.includes("Files")) return;
            event.preventDefault();
            setDragging(true);
        },
        onDragLeave: (event: DragEvent<HTMLElement>) => {
            const related = event.relatedTarget instanceof Node ? event.relatedTarget : null;
            if (!event.currentTarget.contains(related)) setDragging(false);
        },
        onDrop: (event: DragEvent<HTMLElement>) => {
            event.preventDefault();
            setDragging(false);
            const file = event.dataTransfer.files[0];
            if (canCreate && file) readFile(file);
        },
    };
    return { importing, droppedYaml, closeImport, dragging, dropHandlers };
}

type ComposeImport = ReturnType<typeof useComposeImport>;

/**
 * The element's width, measured before the first paint: until then the panel's inset would read 0, and the canvas's
 * first fit and focus would land on a layout that is about to change.
 */
function useElementWidth<T extends HTMLElement>() {
    const ref = useRef<T>(null);
    const [width, setWidth] = useState(0);
    useLayoutEffect(() => {
        const element = ref.current;
        if (!element) return;
        setWidth(element.getBoundingClientRect().width);
        const observer = new ResizeObserver(([entry]) => setWidth(entry.contentRect.width));
        observer.observe(element);
        return () => observer.disconnect();
    }, []);
    return [ref, width] as const;
}

/** An unclaimed Escape closes the first open layer, in the order given. */
function useEscapeLayers(layers: [open: boolean, close: () => void][]) {
    const closeFirstOpen = useEffectEvent(() => layers.find(([open]) => open)?.[1]());
    useEffect(() => {
        const onKeyDown = (event: KeyboardEvent) => {
            if (isUnclaimedEscape(event)) closeFirstOpen();
        };
        window.addEventListener("keydown", onKeyDown);
        return () => window.removeEventListener("keydown", onKeyDown);
    }, []);
}

/** Whether the App panel spans the canvas, for one App's logs; another App or a closed panel starts narrow. */
function usePanelExpansion(shownAppId: string) {
    const [expandedAppId, setExpandedAppId] = useState<string>();
    const expanded = expandedAppId === shownAppId;
    return useMemo(
        () => ({ expanded, setExpanded: (expand: boolean) => setExpandedAppId(expand ? shownAppId : undefined) }),
        [expanded, shownAppId],
    );
}

/**
 * The top bar's end on a canvas: the Environment's tools (filled in by its switcher), then the staged changes and the
 * one Deploy for all of them, or the run that follows them.
 */
function TopbarActions({
    apps,
    projectId,
    projectName,
    environmentId,
    pendingChanges,
    selection,
}: {
    apps: AppExtendedModel[];
    projectId: string;
    projectName: string;
    environmentId: string;
    pendingChanges: PendingAppChange[];
    selection: AppSelection;
}) {
    return (
        <TopbarSlot>
            <span id={ENVIRONMENT_TOOLS_SLOT_ID} data-environment-tools />
            {selection.pending && <Loader label="Loading" size="sm" tone="ink" />}
            <span data-deploy-changes>
                <ProjectDeployBar
                    apps={apps}
                    projectId={projectId}
                    projectName={projectName}
                    environmentId={environmentId}
                    changes={pendingChanges}
                    onOpenDeployment={selection.openDeployment}
                    onSelectApp={selection.selectApp}
                />
            </span>
        </TopbarSlot>
    );
}

/** The dock's own items: New, then shortcuts straight to a repository, a database, an image or a Compose import. */
function CanvasDock({ createActions }: { createActions: ReactNode }) {
    const openNew = useOpenNewMenu();
    if (!createActions) return null;
    const shortcuts: [NewMenuPage, string, ReactNode][] = [
        ["github", "GitHub repo", <IconBrandGithubFilled key="github" aria-hidden="true" />],
        ["database", "Database", <ProductIcon.database key="database" aria-hidden="true" />],
        ["image", "Container image", <ProductIcon.containerImage key="image" aria-hidden="true" />],
        ["compose", "Import Compose", <IconStack2Filled key="compose" aria-hidden="true" />],
    ];
    return (
        <>
            {createActions}
            <span className="vr" aria-hidden="true" />
            {shortcuts.map(([page, label, icon]) => (
                <Tooltip key={page}>
                    <TooltipTrigger asChild>
                        <button type="button" className="icon-btn" aria-label={label} onClick={() => openNew?.(page)}>
                            {icon}
                        </button>
                    </TooltipTrigger>
                    <TooltipContent side="top">
                        {label}
                        {page === "compose" && <span className="tip-sub">Or drop a Compose file on the canvas</span>}
                    </TooltipContent>
                </Tooltip>
            ))}
        </>
    );
}

/** N opens New wherever the canvas has the keyboard, for people who may add Apps. */
function useNewShortcut(enabled: boolean, open: (page: NewMenuPage) => void) {
    const onKey = useEffectEvent((event: KeyboardEvent) => {
        if (!enabled || event.key.toLowerCase() !== "n" || event.shiftKey || !isCanvasKey(event)) return;
        event.preventDefault();
        open("root");
    });
    useEffect(() => {
        window.addEventListener("keydown", onKey);
        return () => window.removeEventListener("keydown", onKey);
    }, []);
}

/**
 * What the screen shows: a phone its list or canvas, with the bar that switches them; an empty Environment has nothing
 * to list, so a phone shows the canvas's ways to start, as a wider screen does.
 */
function shownView(view: ProjectView, apps: AppExtendedModel[], stacks: ProjectStackSummary[]) {
    const empty = apps.length === 0 && stacks.length === 0;
    return { list: view.view === "list" && !empty, bar: view.phone && !empty };
}

/** The right-click menu of an App on the canvas: where it opened and for which App. */
function useContextMenu() {
    const [contextMenu, setContextMenu] = useState<{ appId: string; x: number; y: number }>();
    const openContextMenu = useCallback(
        (appId: string, position: { x: number; y: number }) => setContextMenu({ appId, ...position }),
        [],
    );
    const closeContextMenu = useCallback(() => setContextMenu(undefined), []);
    return { contextMenu, openContextMenu, closeContextMenu };
}

/** The network canvas with its right-click menu for Apps, or the phone's list of App cards. */
function ProjectViews({
    apps,
    stacks,
    connections,
    pendingChanges,
    projectId,
    environmentId,
    environmentName,
    rightInset,
    selection,
    view,
    createActions,
}: {
    apps: AppExtendedModel[];
    stacks: ProjectStackSummary[];
    connections: { source: string; target: string }[];
    pendingChanges: PendingAppChange[];
    projectId: string;
    environmentId: string;
    environmentName: string;
    rightInset: number;
    selection: AppSelection;
    view: ProjectView;
    createActions: ReactNode;
}) {
    const { contextMenu, openContextMenu, closeContextMenu } = useContextMenu();
    const select = useAppSelectMode(apps, projectId);
    const shown = shownView(view, apps, stacks);
    const dock = view.phone ? undefined : <CanvasDock createActions={createActions} />;
    return (
        <>
            {shown.bar && <PhoneViewBar view={view} select={select} />}
            {shown.list ? (
                <MobileAppList
                    apps={apps}
                    stacks={stacks}
                    pendingChanges={pendingChanges}
                    projectId={projectId}
                    environmentId={environmentId}
                    select={select}
                    onSelectApp={selection.openApp}
                />
            ) : (
                <ProjectNetworkGraph
                    apps={apps}
                    stacks={stacks}
                    connections={connections}
                    pendingChanges={pendingChanges}
                    projectId={projectId}
                    environmentId={environmentId}
                    selectedAppId={selection.shownAppId}
                    rightInset={rightInset}
                    onSelectApp={selection.openApp}
                    onAimAtApp={selection.preloadApp}
                    onOpenDeployment={selection.openDeployment}
                    onAppContextMenu={openContextMenu}
                    dock={dock}
                >
                    <StartCanvas
                        show={apps.length === 0}
                        environmentName={environmentName}
                        canCreate={Boolean(createActions)}
                    />
                </ProjectNetworkGraph>
            )}
            {view.phone && <PhoneFloat view={view} select={select} createActions={createActions} />}
            {contextMenu && (
                <CanvasContextMenu
                    menu={contextMenu}
                    apps={apps}
                    selection={selection}
                    managedBy={fileStackName(stacks, contextMenu.appId)}
                    onClose={closeContextMenu}
                />
            )}
        </>
    );
}

/** What floats at the bottom of a phone: select mode's bar on the list while it picks, else New at the right. */
function PhoneFloat({
    view,
    select,
    createActions,
}: {
    view: ProjectView;
    select: AppSelectMode;
    createActions: ReactNode;
}) {
    if (view.view === "list" && select.active) return <SelectionDock select={select} />;
    return createActions ? <div className="canvas-fab">{createActions}</div> : null;
}

/** The phone's bar over the canvas: how many Apps, Select on the list, and List or Canvas. */
function PhoneViewBar({ view, select }: { view: ProjectView; select: AppSelectMode }) {
    const appCount = select.visible.length;
    return (
        <div className="mobile-canvas-bar">
            <span className="tabular-nums">
                {appCount} {appCount === 1 ? "App" : "Apps"}
            </span>
            {view.view === "list" && select.canSelect && !select.active && (
                <Button size="sm" variant="ghost" className="ml-auto" onClick={select.begin}>
                    Select
                </Button>
            )}
            <SegmentedControl
                value={view.view}
                onValueChange={(next) => view.setPhoneView(next === "canvas" ? "canvas" : "list")}
                aria-label="View"
            >
                <SegmentedControlItem value="list">List</SegmentedControlItem>
                <SegmentedControlItem value="canvas">Canvas</SegmentedControlItem>
            </SegmentedControl>
        </div>
    );
}

function ImportPanel({
    projectId,
    environmentId,
    githubInstallations,
    initialYaml,
    onClose,
}: {
    projectId: string;
    environmentId: string;
    githubInstallations: GitHubInstallationViewModel[];
    initialYaml: string;
    onClose: () => void;
}) {
    return (
        <CanvasPanel label="Import Compose">
            <div className="sp-head pb-4">
                <div className="sp-title">
                    <span className="mark lg">
                        <IconStack2Filled aria-hidden="true" />
                    </span>
                    <h2>Import Compose</h2>
                    <div className="actions">
                        <PanelIconButton label="Close Compose import" onClick={onClose}>
                            <IconX />
                        </PanelIconButton>
                    </div>
                </div>
            </div>
            <div className="canvas-panel-scroll sp-body">
                <StackSetup
                    key={initialYaml}
                    projectId={projectId}
                    environmentId={environmentId}
                    githubInstallations={githubInstallations}
                    initialYaml={initialYaml}
                    onImported={onClose}
                />
            </div>
        </CanvasPanel>
    );
}

function AppPanel({
    app,
    selection,
    appContent,
    neverDeployed,
    managedBy,
    projectHasChanges,
}: {
    app: AppExtendedModel;
    selection: AppSelection;
    appContent: ReactNode;
    neverDeployed: boolean;
    managedBy?: string;
    projectHasChanges: boolean;
}) {
    const expansion = usePanelExpansion(app.id);
    const [head, setHead] = useState<HTMLDivElement | null>(null);
    const panelContext = useMemo(() => ({ ...expansion, head }), [expansion, head]);
    const phone = usePhoneScreen();
    const close = () => selection.selectApp();
    useEscapeLayers([
        [panelContext.expanded, () => panelContext.setExpanded(false)],
        [true, close],
    ]);
    return (
        <CanvasPanel label={`${app.name} settings`} expanded={panelContext.expanded}>
            {selection.pending && (
                <div className="sp-progress" aria-hidden="true">
                    <span />
                </div>
            )}
            <div className="sp-head">
                <div className="sp-title">
                    <span className="mark lg">
                        <NodeMark app={app} />
                    </span>
                    <h2 title={app.name}>{app.name}</h2>
                    <AppStatusIndicator appId={app.id} showLabel neverDeployed={neverDeployed} appearance="word" />
                    <div className="actions">
                        {/* The top bar's Deploy is the primary action while the Project has staged changes; a phone
                            hides that one behind the panel, so the panel's Deploy stays the orange one there. */}
                        <AppActionButtons
                            app={app}
                            emphasis={projectHasChanges && !phone ? "secondary" : "primary"}
                            compact
                            onDeleted={close}
                            managedBy={managedBy}
                        />
                        <PanelIconButton
                            label={panelContext.expanded ? "Back to the canvas" : "Full width"}
                            onClick={() => panelContext.setExpanded(!panelContext.expanded)}
                            data-expand
                        >
                            {panelContext.expanded ? <IconArrowsMinimize /> : <IconArrowsMaximize />}
                        </PanelIconButton>
                        <PanelIconButton label="Close App panel" shortcut="esc" onClick={close}>
                            <IconX />
                        </PanelIconButton>
                    </div>
                </div>
                {/* The App's summary line, from the panel's content, which keeps its room until it is there. */}
                <div ref={setHead} data-panel-sub />
            </div>
            <div key={app.id} className="canvas-panel-scroll sp-body">
                <CanvasPanelContext.Provider value={panelContext}>
                    {selection.shownAppId === selection.selectedAppId ? appContent : <PanelSkeleton />}
                </CanvasPanelContext.Provider>
            </div>
        </CanvasPanel>
    );
}

/** One of the panel head's quiet icon buttons, named by its tooltip. */
function PanelIconButton({
    label,
    shortcut,
    onClick,
    children,
    ...props
}: {
    label: string;
    shortcut?: string;
    onClick: () => void;
    children: ReactNode;
    "data-expand"?: boolean;
}) {
    return (
        <Tooltip>
            <TooltipTrigger asChild>
                <button type="button" className="icon-btn sm" aria-label={label} onClick={onClick} {...props}>
                    {children}
                </button>
            </TooltipTrigger>
            <TooltipContent className="flex items-center gap-2">
                {label}
                {shortcut && <Kbd>{shortcut}</Kbd>}
            </TooltipContent>
        </Tooltip>
    );
}

/**
 * A `?new=file` link, as the ⌘K palette's Link fastploy.yaml sends, opens New on its fastploy.yaml page. Dismissing the
 * menu drops the link without a history entry, so going back never opens it again.
 */
function useNewMenuLinkInUrl(): NewMenuLink | undefined {
    const navigate = useNavigate();
    const pathname = useLocation({ select: (location) => location.pathname });
    const searchParams = useSearchParams();
    const linked = searchParams.get("new") === "file";
    return useMemo(() => {
        if (!linked) return undefined;
        const forget = () => {
            const query = new URLSearchParams(searchParams.toString());
            query.delete("new");
            const href = `${pathname}${query.size ? `?${query}` : ""}`;
            CatchUtils.detach(navigate({ href, replace: true, resetScroll: false }), "close the New menu");
        };
        return { page: "file", forget };
    }, [linked, navigate, pathname, searchParams]);
}

/** The canvas page: the New menu its dock, start cards, N key and `?new=file` link share, around the workspace. */
export default function ProjectOverview(props: ProjectOverviewProps) {
    const host = useNewMenuHost();
    const link = useNewMenuLinkInUrl();
    const newMenu = useMemo(() => ({ ...host, link }), [host, link]);
    useNewShortcut(Boolean(props.createActions), host.open);
    return (
        <NewMenuProvider value={newMenu}>
            <ProjectWorkspace {...props} />
        </NewMenuProvider>
    );
}

function ProjectWorkspace({
    apps,
    connections,
    pendingChanges,
    stacks,
    projectId,
    projectName,
    environmentId,
    environmentName,
    selectedAppId,
    githubInstallations,
    environmentSwitcher,
    createActions,
    appContent,
}: ProjectOverviewProps) {
    const selection = useAppSelection(selectedAppId, { projectId, environmentId });
    const view = useProjectView();
    const { canvasRef, canvasWidth, panelResize } = useCanvasGeometry();
    const { permissions } = usePermissions();
    const compose = useComposeImport(permissions?.canCreateApp(projectId) === true);
    const { shownApp, panelOpen } = shownPanel(apps, selection.shownAppId, compose.importing);
    const rightInset = panelRightInset(panelOpen, canvasWidth, panelResize.width);

    return (
        <div className="canvas-stage flex min-h-[420px] min-w-0 flex-col overflow-hidden" data-project-workspace>
            <h1 className="sr-only">
                {projectName}, {environmentName}
            </h1>
            <BreadcrumbSlot>
                <EnvironmentCrumb switcher={environmentSwitcher} />
            </BreadcrumbSlot>
            <TopbarActions
                apps={apps}
                projectId={projectId}
                projectName={projectName}
                environmentId={environmentId}
                pendingChanges={pendingChanges}
                selection={selection}
            />
            <section
                ref={canvasRef}
                className="canvas flex min-h-0 flex-1 flex-col"
                style={panelStyle(panelOpen, panelResize.width)}
                aria-label="Project canvas and App settings"
                {...compose.dropHandlers}
            >
                <DropOverlay show={compose.dragging} />
                <ProjectViews
                    apps={apps}
                    stacks={stacks}
                    connections={connections}
                    pendingChanges={pendingChanges}
                    projectId={projectId}
                    environmentId={environmentId}
                    environmentName={environmentName}
                    rightInset={rightInset}
                    selection={selection}
                    view={view}
                    createActions={createActions}
                />
                <CanvasPanels
                    resize={panelResize}
                    compose={compose}
                    shownApp={shownApp}
                    projectId={projectId}
                    environmentId={environmentId}
                    githubInstallations={githubInstallations}
                    selection={selection}
                    appContent={appContent}
                    pendingChanges={pendingChanges}
                    stacks={stacks}
                />
            </section>
        </div>
    );
}

/** The trail's last crumb: the Environment, switched from its menu. */
function EnvironmentCrumb({ switcher }: { switcher: ReactNode }) {
    return (
        <>
            <span className="slash" aria-hidden="true">
                /
            </span>
            {switcher}
        </>
    );
}

/** The open panel's width, which the canvas's HUD moves aside for. */
function panelStyle(open: boolean, width: number): CSSProperties | undefined {
    return open ? ({ "--sp-w": `${width}px` } as CSSProperties) : undefined;
}

/** The App the panel shows, and whether the panel is open: for that App or for a Compose import. */
function shownPanel(apps: AppExtendedModel[], shownAppId: string | undefined, importing: boolean) {
    const shownApp = apps.find(({ id }) => id === shownAppId);
    return { shownApp, panelOpen: !!shownApp || importing };
}

type ShownPanelProps = {
    compose: ComposeImport;
    shownApp?: AppExtendedModel;
    projectId: string;
    environmentId: string;
    githubInstallations: GitHubInstallationViewModel[];
    selection: AppSelection;
    appContent: ReactNode;
    pendingChanges: ProjectOverviewProps["pendingChanges"];
    stacks: ProjectOverviewProps["stacks"];
};

/** The panel beside the canvas, at the width the person gave it. */
function CanvasPanels({ resize, ...panel }: ShownPanelProps & { resize: PanelResize }) {
    return (
        <PanelResizeContext.Provider value={resize}>
            <ShownPanel {...panel} />
        </PanelResizeContext.Provider>
    );
}

/** The Compose import takes the panel over any open App. */
function ShownPanel({
    compose,
    shownApp,
    projectId,
    environmentId,
    githubInstallations,
    selection,
    appContent,
    pendingChanges,
    stacks,
}: ShownPanelProps) {
    useEscapeLayers([[compose.importing, compose.closeImport]]);
    if (compose.importing)
        return (
            <ImportPanel
                projectId={projectId}
                environmentId={environmentId}
                githubInstallations={githubInstallations}
                initialYaml={compose.droppedYaml}
                onClose={compose.closeImport}
            />
        );
    if (!shownApp) return null;
    return (
        <AppPanel
            app={shownApp}
            selection={selection}
            appContent={appContent}
            neverDeployed={pendingChanges.some(({ appId, isNew }) => isNew && appId === shownApp.id)}
            managedBy={fileStackName(stacks, shownApp.id)}
            projectHasChanges={pendingChanges.length > 0}
        />
    );
}

function DropOverlay({ show }: { show: boolean }) {
    if (!show) return null;
    return (
        <div className="pointer-events-none absolute inset-3 z-overlay flex items-center justify-center rounded-xl border-2 border-dashed border-foreground/40 bg-background/90 text-heading-20 backdrop-blur-sm">
            Drop the Compose file to import it
        </div>
    );
}

const START_CARDS: [NewMenuPage, string, string, ReactNode][] = [
    ["github", "From a GitHub repo", "Builds on every push to a branch", <IconBrandGithubFilled key="github" />],
    ["database", "A database", "PostgreSQL, MySQL, Redis and more", <ProductIcon.database key="database" />],
    ["image", "A container image", "From Docker Hub or any registry", <ProductIcon.containerImage key="image" />],
    ["compose", "Import Compose", "Each service becomes an App", <IconStack2Filled key="compose" />],
];

/**
 * An empty Environment: four ways to start, each opening New on its page, the drop that imports Compose, and the
 * fastploy.yaml guide.
 */
function StartCanvas({
    show,
    environmentName,
    canCreate,
}: {
    show: boolean;
    environmentName: string;
    canCreate: boolean;
}) {
    const openNew = useOpenNewMenu();
    if (!show) return null;
    return (
        <div className="start">
            <div className="start-inner">
                <h2>Put something in {environmentName}</h2>
                <p>
                    {canCreate
                        ? "Every App and database here gets its own private network, domains and Backups."
                        : "Nothing runs here yet."}
                </p>
                {canCreate && (
                    <>
                        <div className="start-grid">
                            {START_CARDS.map(([page, title, detail, icon]) => (
                                <button key={page} type="button" className="start-card" onClick={() => openNew?.(page)}>
                                    <span className="thumb">
                                        <span className="mark" aria-hidden="true">
                                            {icon}
                                        </span>
                                    </span>
                                    <span className="txt">
                                        <b>{title}</b> <span>{detail}</span>
                                    </span>
                                </button>
                            ))}
                        </div>
                        <p className="hint">
                            Or press <Kbd>N</Kbd>, or drop a Compose file here ·{" "}
                            <Link href="/docs/fastploy-yaml" className="link">
                                fastploy.yaml
                            </Link>{" "}
                            deploys a whole repo
                        </p>
                    </>
                )}
            </div>
        </div>
    );
}

function CanvasContextMenu({
    menu,
    apps,
    selection,
    onClose,
    managedBy,
}: {
    menu: { appId: string; x: number; y: number };
    apps: AppExtendedModel[];
    selection: AppSelection;
    onClose: () => void;
    managedBy?: string;
}) {
    const app = apps.find(({ id }) => id === menu.appId);
    if (!app) return null;
    return (
        <AppContextMenu
            key={`${menu.appId}:${menu.x}:${menu.y}`}
            app={app}
            position={menu}
            onOpenApp={() => selection.openApp(app.id)}
            onClose={onClose}
            managedBy={managedBy}
            onDeleted={() => {
                if (selection.shownAppId === app.id) selection.selectApp();
            }}
        />
    );
}

/** The fastploy.yaml Stack that declares an App, which only the file can remove. */
function fileStackName(stacks: ProjectStackSummary[], appId?: string) {
    return stacks.find(
        (stack) => stack.configurationMode !== "IMPORTED" && stack.members.some((member) => member.appId === appId),
    )?.name;
}

type PanelResize = ReturnType<typeof usePanelWidth>;
const PanelResizeContext = createContext<PanelResize | undefined>(undefined);

/** The canvas's width, measured, and the panel's width beside it. */
function useCanvasGeometry() {
    const [canvasRef, canvasWidth] = useElementWidth<HTMLElement>();
    const panelResize = usePanelWidth(canvasRef, canvasWidth);
    return { canvasRef, canvasWidth, panelResize };
}

/**
 * The panel's width beside the canvas: dragged at its left edge or moved with the keyboard there, and remembered in
 * this browser. The canvas keeps a strip showing, so a click on it still reaches another App. It fits the room left
 * beside the panel once, when the drag ends.
 */
function usePanelWidth(canvasRef: RefObject<HTMLElement | null>, canvasWidth: number) {
    const [chosen, setChosen] = useState(() => Number(documentCookies().get(PANEL_WIDTH_COOKIE)?.value) || 0);
    const width = panelWidth(canvasWidth, chosen);
    const max = panelWidth(canvasWidth, Number.POSITIVE_INFINITY);
    const { resizing, handleProps } = useResizeHandle({
        width,
        min: PANEL_MIN,
        max,
        initial: panelWidth(canvasWidth, 0),
        growsToward: "left",
        widthAt: (x) => (canvasRef.current?.getBoundingClientRect().right ?? 0) - PANEL_INSET - x,
        draw: (next) => canvasRef.current?.style.setProperty("--sp-w", `${next}px`),
        commit: (next) => {
            setChosen(next);
            rememberPref(PANEL_WIDTH_COOKIE, String(next));
        },
    });
    return { width, max, resizing, handleProps };
}

function CanvasPanel({ label, expanded, children }: { label: string; expanded?: boolean; children: ReactNode }) {
    const resize = useContext(PanelResizeContext);
    return (
        <section
            aria-label={label}
            data-canvas-panel={expanded ? "expanded" : "open"}
            className={cn("side-panel", expanded && "full", resize?.resizing && "resizing")}
        >
            {resize && !expanded && (
                <hr
                    aria-orientation="vertical"
                    aria-label="Resize panel"
                    aria-valuemin={PANEL_MIN}
                    aria-valuemax={resize.max}
                    aria-valuenow={resize.width}
                    tabIndex={0}
                    {...resize.handleProps}
                    className="sp-resize max-md:hidden"
                />
            )}
            {children}
        </section>
    );
}

/** The tabs every App has (`appTabs`); a database adds Connect, and PostgreSQL Extensions, before Settings. */
const TAB_PLACEHOLDER_WIDTHS = {
    overview: 64,
    deployments: 88,
    logs: 32,
    variables: 64,
    settings: 60,
};

/** The App panel while it loads: the meta line, one bar per tab sized like its label, then the Overview's sections. */
export function PanelSkeleton() {
    return (
        <div className="space-y-6 pt-1" role="status" aria-busy="true" aria-label="Loading App">
            <Skeleton className="h-4 w-64 max-w-full" />
            <div className="flex gap-6 border-b pb-3">
                {Object.entries(TAB_PLACEHOLDER_WIDTHS).map(([tab, width]) => (
                    <Skeleton key={tab} className="h-4" style={{ width }} />
                ))}
            </div>
            {[0, 1].map((section) => (
                <div key={section} className="space-y-3">
                    <Skeleton className="h-4 w-32" />
                    <Skeleton className="h-24 rounded-lg" />
                </div>
            ))}
        </div>
    );
}

/** The header's breadcrumb slot, next to the page trail. */
function BreadcrumbSlot({ children }: { children: ReactNode }) {
    return <SlotPortal id={BREADCRUMB_SLOT_ID}>{children}</SlotPortal>;
}

/** The top bar's actions, before the deploy activity. */
function TopbarSlot({ children }: { children: ReactNode }) {
    return <SlotPortal id={TOPBAR_ACTIONS_SLOT_ID}>{children}</SlotPortal>;
}

/** Runs `go` at once when nothing is unsaved, otherwise once the person agrees to discard their edits. */
function afterDiscardConfirmed(go: () => void) {
    if (!hasUnsavedChanges()) return go();
    void confirmDiscardUnsavedChanges().then((discard) => discard && go());
}

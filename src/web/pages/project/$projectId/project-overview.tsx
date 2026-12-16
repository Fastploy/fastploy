import { IconChevronRight, IconPlus, IconStack2, IconX } from "@tabler/icons-react";
import { useLocation, useNavigate } from "@tanstack/react-router";
import {
    type ComponentProps,
    type CSSProperties,
    createContext,
    type DragEvent,
    lazy,
    type ReactNode,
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
import { createPortal } from "react-dom";
import { toast } from "sonner";
import type { PendingAppChange, ProjectStackSummary } from "@/shared/contracts/app/projects";
import type { AppExtendedModel } from "@/shared/model/app-extended.model";
import type { GitHubInstallationViewModel } from "@/shared/model/github-app.model";
import { appPath, type EnvironmentRef, environmentPath } from "@/shared/utils/dashboard-paths.utils";
import AppStatusIndicator from "@/web/components/custom/app-status-indicator";
import EmptyState from "@/web/components/custom/empty-state";
import { confirmDiscardUnsavedChanges, hasUnsavedChanges } from "@/web/components/custom/settings-form-group.utils";
import { Button } from "@/web/components/ui/button";
import { Loader } from "@/web/components/ui/loader";
import { usePhoneScreen } from "@/web/lib/hooks/use-project-route";
import { useSearchParams } from "@/web/lib/hooks/use-search-params";
import { usePermissions } from "@/web/lib/permissions/use-permissions";
import { CanvasPanelContext } from "@/web/lib/states/canvas-panel.context";
import { documentCookies, rememberPref } from "@/web/lib/utils/browser-prefs.utils";
import { cn } from "@/web/lib/utils/utils";
import { BREADCRUMB_SLOT_ID } from "@/web/shell/breadcrumbs-generator";
import AppActionButtons, { AppContextMenu } from "../app/$appId/app-action-buttons";
import AppTable from "./apps-table";
import ProjectDeployBar from "./project-deploy-bar";
import { PANEL_MIN, PANEL_WIDTH_COOKIE, panelRightInset, panelWidth } from "./project-overview.utils";
import StackSetup from "./stacks/stack-setup";
import StacksList from "./stacks-list";

const LazyProjectNetworkGraph = lazy(() => import("./project-network-graph"));

function ProjectNetworkGraph(props: ComponentProps<typeof LazyProjectNetworkGraph>) {
    return (
        <Suspense fallback={<CanvasSkeleton toolbar={false} />}>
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

/** A phone lists the Apps, where a canvas is hard to use; a wider screen shows the canvas. */
function useProjectView() {
    return usePhoneScreen() ? "list" : "canvas";
}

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
    /** Opens an App's Deployments in the panel, at one deploy's log when given. */
    const openDeployment = useCallback(
        (appId: string, deploymentId?: string) => {
            const query = new URLSearchParams(window.location.search);
            if (deploymentId) query.set("logs", deploymentId);
            else query.delete("logs");
            const path = appPath({ projectId, environmentId, appId, tab: "deployments" });
            if (appId === shownAppId) navigate(appId, path, query);
            else afterDiscardConfirmed(() => navigate(appId, path, query));
        },
        [shownAppId, projectId, environmentId, navigate],
    );
    return { pending, shownAppId, selectedAppId, selectApp, openDeployment };
}

type AppSelection = ReturnType<typeof useAppSelection>;

/**
 * The Compose import panel, open while the URL says `import=compose`. Dropping a YAML file on the
 * canvas opens it with the file's contents.
 */
function useComposeImport(canCreate: boolean) {
    const pathname = useLocation({ select: (location) => location.pathname });
    const searchParams = useSearchParams();
    const [droppedYaml, setDroppedYaml] = useState("");
    const [dragging, setDragging] = useState(false);
    const importing = searchParams.get("import") === "compose" && canCreate;
    const closeImport = useCallback(() => {
        const query = new URLSearchParams(window.location.search);
        query.delete("import");
        window.history.replaceState(null, "", `${pathname}?${query}`);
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

function CanvasToolbar({
    projectId,
    projectName,
    environmentId,
    pendingChanges,
    selection,
    panelOpen,
    createActions,
    inFlow,
    rightInset,
}: {
    projectId: string;
    projectName: string;
    environmentId: string;
    pendingChanges: PendingAppChange[];
    selection: AppSelection;
    panelOpen: boolean;
    createActions: ReactNode;
    /** Above the list, so the list starts below it however many rows it wraps to; over the canvas otherwise. */
    inFlow: boolean;
    /** What the open panel covers, so the deploy bar stays beside it. */
    rightInset: number;
}) {
    return (
        <div
            className={cn(
                "pointer-events-none z-raised flex flex-wrap items-start gap-3 p-3 md:flex-nowrap md:p-4",
                inFlow ? "relative shrink-0" : "absolute inset-x-0 top-0",
            )}
            style={inFlow ? undefined : { right: rightInset }}
        >
            <div className="pointer-events-auto flex shrink-0 items-center gap-2">
                {createActions}
                {selection.pending && !panelOpen && <Loader label="Loading" className="size-4 text-muted-foreground" />}
            </div>
            {/* On a phone the deploy bar takes its own row under the add menu. */}
            <div className="pointer-events-auto min-w-0 basis-full md:ml-auto md:basis-auto">
                <ProjectDeployBar
                    projectId={projectId}
                    projectName={projectName}
                    environmentId={environmentId}
                    changes={pendingChanges}
                    onOpenDeployment={selection.openDeployment}
                />
            </div>
        </div>
    );
}

/** The network canvas with its right-click menu for Apps, or the list of Stacks and Apps. */
function ProjectViews({
    apps,
    stacks,
    connections,
    pendingChanges,
    projectId,
    environmentId,
    rightInset,
    selection,
}: {
    apps: AppExtendedModel[];
    stacks: ProjectStackSummary[];
    connections: { source: string; target: string }[];
    pendingChanges: PendingAppChange[];
    projectId: string;
    environmentId: string;
    rightInset: number;
    selection: AppSelection;
}) {
    const view = useProjectView();
    const [contextMenu, setContextMenu] = useState<{ appId: string; x: number; y: number }>();
    const openContextMenu = useCallback(
        (appId: string, position: { x: number; y: number }) => setContextMenu({ appId, ...position }),
        [],
    );
    if (view === "list") return <ProjectList stacks={stacks} apps={apps} projectId={projectId} />;
    return (
        <>
            <ProjectNetworkGraph
                apps={apps}
                stacks={stacks}
                connections={connections}
                pendingChanges={pendingChanges}
                projectId={projectId}
                environmentId={environmentId}
                selectedAppId={selection.shownAppId}
                rightInset={rightInset}
                onSelectApp={selection.selectApp}
                onOpenDeployment={selection.openDeployment}
                onAppContextMenu={openContextMenu}
            >
                <EmptyCanvas show={apps.length === 0} />
            </ProjectNetworkGraph>
            {contextMenu && (
                <CanvasContextMenu
                    menu={contextMenu}
                    apps={apps}
                    selection={selection}
                    managedBy={fileStackName(stacks, contextMenu.appId)}
                    onClose={() => setContextMenu(undefined)}
                />
            )}
        </>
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
            <div className="flex shrink-0 items-center gap-3 px-6 pb-2 pt-4">
                <span className="flex size-9 shrink-0 items-center justify-center rounded-lg border bg-surface-hover text-muted-foreground">
                    <IconStack2 className="size-5" aria-hidden="true" />
                </span>
                <h2 className="min-w-0 flex-1 text-heading-20">Import Compose</h2>
                <Button variant="ghost" size="icon" aria-label="Close Compose import" onClick={onClose}>
                    <IconX />
                </Button>
            </div>
            <div className="canvas-panel-scroll min-h-0 flex-1 overflow-y-auto overscroll-contain px-6 pt-2">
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
    const panelContext = usePanelExpansion(app.id);
    const close = () => selection.selectApp();
    useEscapeLayers([
        [panelContext.expanded, () => panelContext.setExpanded(false)],
        [true, close],
    ]);
    return (
        <CanvasPanel label={`${app.name} settings`} expanded={panelContext.expanded}>
            {selection.pending && (
                <div className="absolute inset-x-0 top-0 z-raised h-0.5 overflow-hidden" aria-hidden="true">
                    <div className="h-full w-1/3 animate-[canvas-progress_1s_ease-in-out_infinite] bg-foreground/40" />
                </div>
            )}
            <div className="flex shrink-0 flex-wrap items-center gap-3 px-6 pb-2 pt-4">
                <div className="flex min-w-0 flex-1 flex-wrap items-center gap-x-3 gap-y-1">
                    <h2 className="min-w-0 break-words text-heading-20 md:truncate">{app.name}</h2>
                    <AppStatusIndicator appId={app.id} showLabel neverDeployed={neverDeployed} />
                </div>
                <div className="order-1 flex w-full justify-end md:order-none md:w-auto">
                    {/* The deploy bar's Deploy is the primary action while the Project has staged changes. */}
                    <AppActionButtons
                        app={app}
                        emphasis={projectHasChanges ? "secondary" : "primary"}
                        onDeleted={close}
                        managedBy={managedBy}
                    />
                </div>
                <Button variant="ghost" size="icon" onClick={close} aria-label="Close App panel">
                    <IconX />
                </Button>
            </div>
            <div
                key={app.id}
                className="canvas-panel-scroll min-h-0 flex-1 overflow-y-auto overscroll-contain px-6 pb-6"
            >
                <CanvasPanelContext.Provider value={panelContext}>
                    {selection.shownAppId === selection.selectedAppId ? appContent : <PanelSkeleton />}
                </CanvasPanelContext.Provider>
            </div>
        </CanvasPanel>
    );
}

export default function ProjectOverview({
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
    const listView = useProjectView() === "list";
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
                <IconChevronRight className="size-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />
                {environmentSwitcher}
            </BreadcrumbSlot>
            <section
                ref={canvasRef}
                className={cn("relative min-h-0 flex-1 overflow-hidden", listView && "flex flex-col")}
                aria-label="Project canvas and App settings"
                {...compose.dropHandlers}
            >
                <DropOverlay show={compose.dragging} />
                <CanvasToolbar
                    projectId={projectId}
                    projectName={projectName}
                    environmentId={environmentId}
                    pendingChanges={pendingChanges}
                    selection={selection}
                    panelOpen={panelOpen}
                    createActions={createActions}
                    inFlow={listView}
                    rightInset={rightInset}
                />
                <ProjectViews
                    apps={apps}
                    stacks={stacks}
                    connections={connections}
                    pendingChanges={pendingChanges}
                    projectId={projectId}
                    environmentId={environmentId}
                    rightInset={rightInset}
                    selection={selection}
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

/** The toolbar's New is on screen beside it, so the empty canvas says where to start without a second button. */
function EmptyCanvas({ show }: { show: boolean }) {
    if (!show) return null;
    return (
        <div className="pointer-events-none absolute inset-0 z-raised flex items-center justify-center p-6">
            <EmptyState
                size="sm"
                icon={IconPlus}
                title="Add your first App"
                description="Start from a repository, an image or a database with New, or drop a Compose file here."
                className="w-full max-w-sm bg-card/85 shadow-lg backdrop-blur"
            />
        </div>
    );
}

function ProjectList({
    stacks,
    apps,
    projectId,
}: {
    stacks: ProjectStackSummary[];
    apps: AppExtendedModel[];
    projectId: string;
}) {
    const { permissions } = usePermissions();
    return (
        <div className="min-h-0 flex-1 overflow-y-auto px-6 pb-6">
            {stacks.length > 0 && (
                <StacksList stacks={stacks.filter((stack) => stack.configurationMode !== "IMPORTED")} />
            )}
            <AppTable app={apps} projectId={projectId} permissions={permissions} />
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
            onOpenApp={() => selection.selectApp(app.id)}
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
    const panelResize = usePanelWidth(canvasWidth);
    return { canvasRef, canvasWidth, panelResize };
}

/**
 * The panel's width beside the canvas: dragged at its left edge or moved with the arrow keys there, and remembered in
 * this browser. The canvas keeps a strip showing, so a click on it still reaches another App.
 */
function usePanelWidth(canvasWidth: number) {
    const [chosen, setChosen] = useState(() => Number(documentCookies().get(PANEL_WIDTH_COOKIE)?.value) || 0);
    const [dragging, setDragging] = useState(false);
    const width = panelWidth(canvasWidth, chosen);
    const choose = (next: number) => {
        const value = panelWidth(canvasWidth, next);
        setChosen(value);
        return value;
    };
    const remember = (value: number) => rememberPref(PANEL_WIDTH_COOKIE, String(value));
    const handleProps = {
        onPointerDown(event: React.PointerEvent<HTMLHRElement>) {
            event.preventDefault();
            event.currentTarget.setPointerCapture(event.pointerId);
            setDragging(true);
        },
        onPointerMove(event: React.PointerEvent<HTMLHRElement>) {
            const panel = event.currentTarget.parentElement;
            if (dragging && panel) choose(panel.getBoundingClientRect().right - event.clientX);
        },
        onPointerUp() {
            if (!dragging) return;
            setDragging(false);
            remember(width);
        },
        onKeyDown(event: React.KeyboardEvent<HTMLHRElement>) {
            if (event.key === "ArrowLeft") remember(choose(width + 16));
            if (event.key === "ArrowRight") remember(choose(width - 16));
        },
    };
    return { width, dragging, handleProps };
}

function CanvasPanel({ label, expanded, children }: { label: string; expanded?: boolean; children: ReactNode }) {
    const resize = useContext(PanelResizeContext);
    return (
        <section
            aria-label={label}
            data-canvas-panel={expanded ? "expanded" : "open"}
            style={resize && ({ "--panel-width": `${resize.width}px` } as CSSProperties)}
            className={cn(
                "absolute inset-y-0 right-0 z-sticky flex w-full min-w-0 flex-col overflow-hidden border-l bg-background transition-[width] duration-slow ease-enter animate-in fade-in-0 slide-in-from-right-6",
                expanded ? "md:w-full" : "md:w-[var(--panel-width,min(56%,640px))]",
                resize?.dragging && "transition-none select-none",
            )}
        >
            {resize && !expanded && (
                <hr
                    aria-orientation="vertical"
                    aria-label="Resize panel"
                    aria-valuemin={PANEL_MIN}
                    aria-valuenow={resize.width}
                    tabIndex={0}
                    {...resize.handleProps}
                    className="absolute inset-y-0 left-0 z-raised m-0 h-full w-2 cursor-col-resize border-x-[3.5px] border-transparent bg-clip-padding outline-none transition-colors duration-fast hover:bg-surface-active focus-visible:bg-brand active:bg-brand max-md:hidden"
                />
            )}
            {children}
        </section>
    );
}

/** Where the canvas's cards and toolbar will be, while the Environment loads: shaped like them, never a spinner. */
export function CanvasSkeleton({ toolbar = true }: { toolbar?: boolean }) {
    return (
        <div
            className="relative h-full min-h-[420px] overflow-hidden"
            role="status"
            aria-busy="true"
            aria-label="Loading the canvas"
        >
            {toolbar && (
                <div className="flex items-center gap-2 p-3 md:p-4">
                    <span className="h-8 w-40 animate-pulse rounded-md bg-surface-active" />
                    <span className="h-8 w-20 animate-pulse rounded-md bg-surface-active" />
                </div>
            )}
            <div className="grid w-fit grid-cols-1 gap-6 p-12 md:grid-cols-2">
                {[0, 1, 2].map((card) => (
                    <span key={card} className="block h-[92px] w-[240px] animate-pulse rounded-lg border bg-card" />
                ))}
            </div>
        </div>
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
            <span className="block h-4 w-64 max-w-full animate-pulse rounded bg-surface-active" />
            <div className="flex gap-6 border-b pb-3">
                {Object.entries(TAB_PLACEHOLDER_WIDTHS).map(([tab, width]) => (
                    <span key={tab} className="h-4 animate-pulse rounded bg-surface-active" style={{ width }} />
                ))}
            </div>
            {[0, 1].map((section) => (
                <div key={section} className="space-y-3">
                    <span className="block h-4 w-32 animate-pulse rounded bg-surface-active" />
                    <span className="block h-24 animate-pulse rounded-lg bg-surface-hover" />
                </div>
            ))}
        </div>
    );
}

/** Renders children into the header's breadcrumb slot, next to the page trail. */
function BreadcrumbSlot({ children }: { children: ReactNode }) {
    const [target, setTarget] = useState<HTMLElement | null>(null);
    useEffect(() => setTarget(document.getElementById(BREADCRUMB_SLOT_ID)), []);
    return target ? createPortal(children, target) : null;
}

/** Runs `go` at once when nothing is unsaved, otherwise once the person agrees to discard their edits. */
function afterDiscardConfirmed(go: () => void) {
    if (!hasUnsavedChanges()) return go();
    void confirmDiscardUnsavedChanges().then((discard) => discard && go());
}

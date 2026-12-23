import {
    IconChevronRight,
    IconLockFilled,
    IconPlusFilled,
    IconStack2Filled,
    IconWorldFilled,
} from "@tabler/icons-react";
import {
    Background,
    BackgroundVariant,
    type Edge,
    Handle,
    MiniMap,
    type Node,
    Position,
    ReactFlow,
    type ReactFlowInstance,
    SelectionMode,
    useNodesState,
} from "@xyflow/react";
import {
    memo,
    type FocusEvent as ReactFocusEvent,
    type KeyboardEvent as ReactKeyboardEvent,
    type MouseEvent as ReactMouseEvent,
    type ReactNode,
    type RefObject,
    useCallback,
    useEffect,
    useMemo,
    useRef,
    useState,
} from "react";
import { useShallow } from "zustand/react/shallow";
import { publicPort } from "@/shared/model/public-database.model";
import { describeStatus } from "@/shared/status/registry";
import { GraphControls } from "@/web/components/custom/graph-controls";
import { Link } from "@/web/components/ui/link";
import { usePhoneScreen } from "@/web/lib/hooks/use-project-route";
import { useAppStatus } from "@/web/lib/states/zustand.states";
import { isServing } from "@/web/lib/utils/app-state.utils";
import { cachedRouteEdges, type Route, type RouteCache } from "./canvas-edge-routing.utils";
import { CanvasFocus, FirstFit, FitToCanvas, useAutoFit } from "./canvas-viewport";
import "@xyflow/react/dist/style.css";

import type { PendingAppChange } from "@/shared/contracts/app/projects";
import type { AppExtendedModel } from "@/shared/model/app-extended.model";
import { type EnvironmentRef, stackPath } from "@/shared/utils/dashboard-paths.utils";
import { TooltipProvider } from "@/web/components/ui/tooltip";
import { cn } from "@/web/lib/utils/utils";
import { AimedAppContext } from "./aimed-app";
import { NodeHint } from "./node-hint";
import { AppNode, type AppNodeData } from "./project-network-app-node";
import {
    ATTACHED_SPACE,
    type CanvasStack,
    canvasFit,
    fitCanvas,
    type InternetLine,
    internetCard,
    keepMeasured,
    layoutBlock,
    layoutStacks,
    NODE_HEIGHT,
    NODE_WIDTH,
    placeWithoutOverlap,
    routeLinks,
    routeNode,
    STACK_PADDING,
    stackFrame,
    type TrafficLink,
    trafficEdges,
    trafficPath,
} from "./project-network-graph.utils";
import { StackFrameActions } from "./stack-frame-actions";
import { TrafficEdge } from "./traffic-edge";

interface ProjectNetworkGraphProps {
    apps: AppExtendedModel[];
    /** Compose Stacks; their Apps sit together inside a labeled frame. */
    stacks?: { id: string; name: string; configurationMode?: string; members: { appId: string }[] }[];
    connections: { source: string; target: string }[];
    pendingChanges: PendingAppChange[];
    projectId: string;
    environmentId: string;
    selectedAppId?: string;
    /** Screen pixels the App panel covers on the right, so focus and fit keep Apps visible beside it. */
    rightInset: number;
    onSelectApp: (appId?: string) => void;
    /** Someone aims at an App, with the pointer or the keyboard, and may open it next. */
    onAimAtApp: (appId: string) => void;
    /** Right-click on an App card, at the pointer's screen position. */
    onAppContextMenu?: (appId: string, position: { x: number; y: number }) => void;
    /** Opens the App panel on its Deployments, at one deploy when given. */
    onOpenDeployment: (appId: string, deploymentId?: string) => void;
    /** The page's own items in the canvas dock, such as New. */
    dock?: ReactNode;
    children?: ReactNode;
}

/** One row of the Internet card: a public address and the App it reaches, or the rest folded into one row. */
type InternetRow = {
    key: string;
    appId: string;
    appName: string;
    address: string;
    /** An App domain's state; a public database's address has none. */
    status?: string;
    /** A hostname under the Compute's own domain, which Fastploy gives every App. */
    builtIn?: boolean;
    dimmed: boolean;
    /** The addresses folded into a last "N more domains" row. */
    more?: string[];
};
type InternetData = {
    rows: InternetRow[];
    domainCount: number;
    databaseCount: number;
    width: number;
    height: number;
};

const plural = (count: number, word: string) => `${count} ${word}${count === 1 ? "" : "s"}`;

/** "3 domains · 1 public database": what the Internet reaches, counted. */
function internetSummary({ domainCount, databaseCount }: Pick<InternetData, "domainCount" | "databaseCount">) {
    return [
        domainCount > 0 && plural(domainCount, "domain"),
        databaseCount > 0 && plural(databaseCount, "public database"),
    ]
        .filter(Boolean)
        .join(" · ");
}

type PublicAddress = { address: string; status?: string; builtIn?: boolean };

/** What the Internet reaches of an App: its domains, and a public database's address and port. */
function publicAddresses(app: AppExtendedModel): PublicAddress[] {
    // A hostname without a Domain of the Organization's is built in, as the Domains page lists it.
    const domains = app.domains.map(({ hostname, pathPrefix, status, domainId }) => ({
        address: pathPrefix === "/" ? hostname : `${hostname}${pathPrefix}`,
        status,
        builtIn: !domainId,
    }));
    const port = app.publicDomain ? publicPort(app) : undefined;
    return port === undefined ? domains : [...domains, { address: `${app.publicDomain}:${port}` }];
}

/**
 * Where the Internet reaches the Environment: its label above, then every public address as a row, the start of its
 * line to the App. It follows the public Apps, so it is never dragged on its own.
 */
const InternetNode = memo(function InternetNode({ data }: { data: InternetData }) {
    return (
        <div className={cn("node", "internet")} style={{ height: data.height }}>
            <div className="node-label">
                <IconWorldFilled aria-hidden="true" />
                Internet<span className="kind">{internetSummary(data)}</span>
            </div>
            <ul className="node-card" aria-label="Public domains">
                {data.rows.map((row) => (
                    <InternetRowItem key={row.key} row={row} />
                ))}
            </ul>
            {/* React Flow reads where lines start from this whenever the card's size changes, as when a domain goes. */}
            <Handle type="source" position={Position.Right} className="!invisible" />
        </div>
    );
});

/** A domain is live once it answers over HTTPS; its lock is green then, as the design draws a valid certificate. */
function InternetRowItem({ row }: { row: InternetRow }) {
    if (row.more)
        return (
            <NodeHint side="left" label={`${row.more.length} more domains`} sub={listed(row.more)}>
                <li className={cn("dom-row dom-more", row.dimmed && "dimmed")}>
                    <Link href="/domains" className="nodrag">
                        <IconPlusFilled aria-hidden="true" />
                        <span>{row.more.length} more domains</span>
                        <IconChevronRight aria-hidden="true" className="end" />
                    </Link>
                </li>
            </NodeHint>
        );
    return (
        <NodeHint side="left" label={addressState(row)} sub={`Reaches ${row.appName}`}>
            <li
                className={cn(
                    "dom-row",
                    row.status !== "ACTIVE" && "pending",
                    row.builtIn && "builtin",
                    row.dimmed && "dimmed",
                )}
            >
                <IconLockFilled aria-hidden="true" />
                <span>{row.address}</span>
            </li>
        </NodeHint>
    );
}

/** An address's hint: a live built-in domain is just that, any other domain says its state. */
function addressState(row: InternetRow) {
    if (!row.status) return "Public database";
    if (row.builtIn && row.status === "ACTIVE") return "Built-in domain";
    return describeStatus("appDomain", row.status).label;
}

/** A hint names the first eight, then how many more. */
function listed(names: string[]) {
    return `${names.slice(0, 8).join(", ")}${names.length > 8 ? `, and ${names.length - 8} more` : ""}`;
}

const edgeTypes = { traffic: TrafficEdge };
const STACK_GAP = 72;

type StackFrameData = EnvironmentRef & {
    name: string;
    stackId: string;
    imported: boolean;
    appCount: number;
    width: number;
    height: number;
};

/** A Stack's frame: its name and a way to the Stack, behind the Apps it groups. */
const StackFrameNode = memo(function StackFrameNode({ data }: { data: StackFrameData }) {
    return (
        <div className="stack-frame" style={{ width: data.width, height: data.height }}>
            <div className="stack-frame-head">
                <IconStack2Filled aria-hidden="true" />
                <span className="text-foreground">{data.name}</span>
                {data.imported ? (
                    <StackFrameActions stack={data} />
                ) : (
                    <Link href={stackPath(data)} className="link">
                        Open Stack
                    </Link>
                )}
            </div>
        </div>
    );
});

const nodeTypes = { appNode: AppNode, internetNode: InternetNode, stackFrame: StackFrameNode };
/**
 * Constant options, so React Flow sees no change when the canvas renders again. A bare number would be pixels, so
 * the padding is the share of the canvas that React Flow 12's `0.2` left on each side: (1 - 1 / 1.2) / 2.
 */
const FIT_VIEW_OPTIONS = { padding: "8.33%", maxZoom: 1 } as const;
const MULTI_SELECTION_KEYS = ["Meta", "Control", "Shift"];
/** How long Fit everything and Tidy take to move the canvas. */
const FIT_MS = 400;
const PRO_OPTIONS = { hideAttribution: true };
const MINIMAP_SIZE = { width: 152, height: 96 };
/**
 * How the map draws each node: every card a quiet block, the Internet's too, a Stack's frame only its outline, and a
 * failed App in red, fainter while its previous version still serves.
 */
function useMinimapNodeClass() {
    const failures = useAppStatus(
        useShallow((state) =>
            [...state.appStatus.values()]
                .filter(({ deploymentStatus }) => deploymentStatus === "ERROR")
                .map((status) => `${status.appId}:${isServing(status) ? "attn" : "failed"}`),
        ),
    );
    return useMemo(() => {
        const failed = new Map(failures.map((entry) => entry.split(":") as [string, string]));
        return (node: Node) => (node.type === "stackFrame" ? "frame" : (failed.get(node.id) ?? ""));
    }, [failures]);
}

/** The whole canvas in its corner, to see where the Apps are and move the view. */
function CanvasMap() {
    return (
        <MiniMap
            className="hud hud-map"
            position="bottom-left"
            style={MINIMAP_SIZE}
            nodeClassName={useMinimapNodeClass()}
            nodeBorderRadius={10}
            ariaLabel="Map of the canvas"
            pannable
        />
    );
}

/** Room between columns for every line's own lane, as the design spaces them. */
const COLUMN_GAP = 150;
/** Room under each card for a failed deploy's line, so the next App's name never touches it. */
const ROW_GAP = 72;
const INTERNET_GAP = 150;

/** One empty list, so a canvas without Stacks does not lay itself out again on every render. */
const NO_STACKS: NonNullable<ProjectNetworkGraphProps["stacks"]> = [];

export default function ProjectNetworkGraph({
    apps,
    stacks = NO_STACKS,
    connections,
    pendingChanges,
    projectId,
    environmentId,
    selectedAppId,
    rightInset,
    onSelectApp,
    onAimAtApp,
    onAppContextMenu,
    onOpenDeployment,
    dock,
    children,
}: ProjectNetworkGraphProps) {
    const { flowRef, handlers, openOnEnter } = useCanvasHandlers(onSelectApp, onAppContextMenu);
    const aim = useAim(onAimAtApp);
    const { frameRef, fitted, markFitted, autoFit, fit, fitAll } = useCanvasFit(flowRef, rightInset);
    const { canvasNodes, edges, onNodesChange, persistLayout, tidyLayout } = useCanvasGraph(
        { apps, stacks, connections, pendingChanges, projectId, environmentId, selectedAppId, onOpenDeployment },
        fitAll,
    );

    return (
        <div
            ref={frameRef}
            className="relative size-full min-h-0 overflow-hidden"
            onKeyDownCapture={openOnEnter}
            onFocusCapture={aim.onFocus}
            onBlurCapture={aim.onBlur}
        >
            <TooltipProvider delayDuration={300}>
                <AimedAppContext.Provider value={aim.appId}>
                    <ReactFlow<Node, Edge>
                        nodes={canvasNodes}
                        edges={edges}
                        onNodesChange={onNodesChange}
                        nodeTypes={nodeTypes}
                        edgeTypes={edgeTypes}
                        fitView
                        fitViewOptions={FIT_VIEW_OPTIONS}
                        minZoom={0.25}
                        maxZoom={1.75}
                        nodesDraggable
                        nodesConnectable={false}
                        edgesFocusable={false}
                        elementsSelectable
                        selectionOnDrag={false}
                        selectionMode={SelectionMode.Partial}
                        panOnDrag
                        panOnScroll
                        zoomOnDoubleClick={false}
                        multiSelectionKeyCode={MULTI_SELECTION_KEYS}
                        className={cn("fastploy-canvas", !fitted && "fastploy-canvas-prefit")}
                        proOptions={PRO_OPTIONS}
                        onNodeDragStop={persistLayout}
                        onMoveStart={autoFit.onMoveStart}
                        {...handlers}
                        onNodeMouseEnter={aim.onNodeMouseEnter}
                        onNodeMouseLeave={aim.onNodeMouseLeave}
                        deleteKeyCode={null}
                    >
                        <CanvasFocus appId={selectedAppId} rightInset={rightInset} shown={fitted} />
                        <FirstFit onFitted={markFitted} />
                        <FitToCanvas fit={fit} autoFit={autoFit} appOpen={selectedAppId !== undefined} />
                        <Background variant={BackgroundVariant.Dots} gap={20} size={2} color="var(--canvas-dot)" />
                        <CanvasMap />
                        <GraphControls fitCanvas={fitAll} onTidy={tidyLayout} onZoom={autoFit.hold} dock={dock} />
                    </ReactFlow>
                </AimedAppContext.Provider>
            </TooltipProvider>
            {children}
        </div>
    );
}

/**
 * The room a fit leaves around the Apps, whether the first fit has landed, whether the canvas still fits itself, and
 * the fit Fit everything and Tidy end with, which hands the canvas back to fitting itself. The frame's size is the
 * canvas's.
 */
function useCanvasFit(flowRef: RefObject<ReactFlowInstance<Node, Edge> | null>, rightInset: number) {
    const phone = usePhoneScreen();
    const autoFit = useAutoFit();
    const frameRef = useRef<HTMLDivElement>(null);
    const [fitted, setFitted] = useState(false);
    const markFitted = useCallback(() => setFitted(true), []);
    const fit = useMemo(() => canvasFit(rightInset, phone), [rightInset, phone]);
    const fitAll = useCallback(
        (duration = FIT_MS) => {
            autoFit.release();
            const flow = flowRef.current;
            const frame = frameRef.current;
            if (flow && frame) fitCanvas(flow, { width: frame.clientWidth, height: frame.clientHeight }, fit, duration);
        },
        [autoFit, fit, flowRef],
    );
    return { frameRef, fitted, markFitted, autoFit, fit, fitAll };
}

type CanvasGraphInput = Pick<
    ProjectNetworkGraphProps,
    "apps" | "connections" | "pendingChanges" | "projectId" | "environmentId" | "selectedAppId" | "onOpenDeployment"
> & { stacks: NonNullable<ProjectNetworkGraphProps["stacks"]> };

/**
 * What the canvas draws: the generated layout, the spots Apps were dragged to, and the frames, Internet
 * card and lines around them, each rebuilt only when what it depends on changes.
 */
function useCanvasGraph(
    {
        apps,
        stacks,
        connections,
        pendingChanges,
        projectId,
        environmentId,
        selectedAppId,
        onOpenDeployment,
    }: CanvasGraphInput,
    fitAll: () => void,
) {
    const {
        nodes: generatedNodes,
        links,
        sizes,
        canvasStacks,
    } = useMemo(
        () => canvasLayout(apps, stacks, connections, pendingChanges, onOpenDeployment),
        [apps, stacks, pendingChanges, connections, onOpenDeployment],
    );
    const { nodes, onNodesChange, persistLayout, tidyLayout } = useSavedLayout(
        `fastploy:project-canvas:${projectId}:${environmentId}`,
        generatedNodes,
        sizes,
        fitAll,
    );
    const cache = useRef({ drawn: new WeakMap<Node, Node>(), routes: { key: "", routes: new Map<string, Route>() } });
    const view = useMemo(
        () =>
            trafficView(
                { apps, nodes, canvasStacks, links, sizes, projectId, environmentId, selectedAppId },
                cache.current,
            ),
        [apps, nodes, canvasStacks, links, sizes, projectId, environmentId, selectedAppId],
    );
    return { ...view, onNodesChange, persistLayout, tidyLayout };
}

/** The App whose card holds the focus itself, not a control inside it. */
function focusedAppId(target: EventTarget) {
    const card = target instanceof HTMLElement && target.classList.contains("react-flow__node-appNode");
    return card ? target.dataset.id : undefined;
}

/** How long the pointer rests on a card before it counts as aimed at, so crossing the canvas starts nothing. */
const AIM_MS = 50;

/** Which App someone is about to open: the card the pointer rests on, or the one the keyboard is on. */
function useAim(onAimAtApp: ProjectNetworkGraphProps["onAimAtApp"]) {
    const [appId, setAppId] = useState<string>();
    const timer = useRef<ReturnType<typeof setTimeout>>(undefined);
    // The pointer and the keyboard may be on different cards: the later one aims, and only it lets go.
    const aimedBy = useRef<"pointer" | "keyboard">(undefined);
    useEffect(() => () => clearTimeout(timer.current), []);
    const aim = useCallback(
        (by: "pointer" | "keyboard", id: string) => {
            clearTimeout(timer.current);
            aimedBy.current = by;
            timer.current = setTimeout(() => {
                setAppId(id);
                onAimAtApp(id);
            }, AIM_MS);
        },
        [onAimAtApp],
    );
    const release = useCallback((by: "pointer" | "keyboard") => {
        if (aimedBy.current !== by) return;
        clearTimeout(timer.current);
        setAppId(undefined);
    }, []);
    const onNodeMouseEnter = useCallback(
        (_event: ReactMouseEvent, node: Node) => {
            if (node.type === "appNode") aim("pointer", node.id);
        },
        [aim],
    );
    const onNodeMouseLeave = useCallback(() => release("pointer"), [release]);
    const onFocus = useCallback(
        (event: ReactFocusEvent) => {
            const id = focusedAppId(event.target);
            if (id) aim("keyboard", id);
        },
        [aim],
    );
    const onBlur = useCallback(() => release("keyboard"), [release]);
    return { appId, onNodeMouseEnter, onNodeMouseLeave, onFocus, onBlur };
}

/** React Flow's instance and event handlers, kept stable so a render of the canvas hands it nothing new. */
function useCanvasHandlers(
    onSelectApp: ProjectNetworkGraphProps["onSelectApp"],
    onAppContextMenu: ProjectNetworkGraphProps["onAppContextMenu"],
) {
    const flowRef = useRef<ReactFlowInstance<Node, Edge> | null>(null);
    const onInit = useCallback((instance: ReactFlowInstance<Node, Edge>) => {
        flowRef.current = instance;
    }, []);
    const onNodeClick = useCallback(
        (_event: ReactMouseEvent, node: Node) => {
            if (node.type === "appNode") onSelectApp(node.id);
        },
        [onSelectApp],
    );
    const onPaneClick = useCallback(() => onSelectApp(), [onSelectApp]);
    const onNodeContextMenu = useCallback(
        (event: ReactMouseEvent, node: Node) => {
            if (node.type !== "appNode" || !onAppContextMenu) return;
            event.preventDefault();
            onAppContextMenu(node.id, { x: event.clientX, y: event.clientY });
        },
        [onAppContextMenu],
    );
    // React Flow's Enter only selects a focused node; here it opens the App, as a click does. Arrows still move it.
    const openOnEnter = useCallback(
        (event: ReactKeyboardEvent) => {
            const appId = event.key === "Enter" ? focusedAppId(event.target) : undefined;
            if (!appId) return;
            event.preventDefault();
            onSelectApp(appId);
        },
        [onSelectApp],
    );
    return { flowRef, handlers: { onInit, onNodeClick, onPaneClick, onNodeContextMenu }, openOnEnter };
}

/**
 * The Apps where they sit: the generated layout, except for Apps the user dragged, which keep their
 * spot in `localStorage` while the rest step aside. Tidying forgets the dragged spots.
 */
function useSavedLayout(
    storageKey: string,
    generatedNodes: Node[],
    sizes: Map<string, { width: number; height: number }>,
    fitAll: () => void,
) {
    const [nodes, setNodes, onNodesChange] = useNodesState(generatedNodes);

    useEffect(() => {
        const savedPositions = readSavedPositions(storageKey);
        const merged = generatedNodes.map((node) => ({ ...node, position: savedPositions[node.id] ?? node.position }));
        const dragged = new Set(generatedNodes.map(({ id }) => id).filter((id) => savedPositions[id]));
        const placed = placeWithoutOverlap(
            merged,
            dragged,
            ({ id }) => sizes.get(id) ?? { width: NODE_WIDTH, height: NODE_HEIGHT },
        );
        setNodes((current) => keepMeasured(placed, current));
    }, [generatedNodes, sizes, setNodes, storageKey]);

    // Only dragged nodes are remembered, so the others keep following the layout as Apps come and go.
    const persistLayout = useCallback(
        (_event: unknown, _node: Node, draggedNodes: Node[]) => {
            const positions = readSavedPositions(storageKey);
            for (const { id, position } of draggedNodes) positions[id] = position;
            window.localStorage.setItem(storageKey, JSON.stringify(positions));
        },
        [storageKey],
    );

    const tidyLayout = useCallback(() => {
        window.localStorage.removeItem(storageKey);
        setNodes((current) => keepMeasured(generatedNodes, current));
        window.requestAnimationFrame(() => fitAll());
    }, [generatedNodes, setNodes, storageKey, fitAll]);

    return { nodes, onNodesChange, persistLayout, tidyLayout };
}

/** Loose Apps first, then each Stack in its frame below, all in columns by how far a request travels. */
function canvasLayout(
    apps: AppExtendedModel[],
    stacks: NonNullable<ProjectNetworkGraphProps["stacks"]>,
    connections: TrafficLink[],
    pendingChanges: PendingAppChange[],
    onOpenDeployment: AppNodeData["onOpenDeployment"],
) {
    const changes = new Map(pendingChanges.map((change) => [change.appId, change]));
    const appsById = new Map(apps.map((app) => [app.id, app]));
    const canvasStacks = toCanvasStacks(stacks, apps);
    const stacked = new Set(canvasStacks.flatMap(({ appIds }) => appIds));
    const looseIds = apps.map(({ id }) => id).filter((id) => !stacked.has(id));
    const links = [...new Map(connections.map((link) => [`${link.source}:${link.target}`, link])).values()];
    const options = {
        sizeOf: (appId: string) => ({ width: NODE_WIDTH, height: nodeHeight(appsById.get(appId)) }),
        isPublic: (appId: string) => {
            const app = appsById.get(appId);
            return app ? publicAddresses(app).length > 0 : false;
        },
        isDatabase: (appId: string) => appsById.get(appId)?.appType !== "APP",
        gap: { column: COLUMN_GAP, row: ROW_GAP, stack: STACK_GAP },
    };
    const loose = layoutBlock(looseIds, links, { x: 0, y: 0 }, options);
    const top = looseIds.length ? loose.height + STACK_GAP : 0;
    const stackBlocks = layoutStacks(canvasStacks, -STACK_PADDING.side, top, links, options);
    const nodes: Node[] = [...loose.positions, ...stackBlocks.positions].map(([appId, position]) => {
        const app = appsById.get(appId) as AppExtendedModel;
        return {
            id: appId,
            position,
            data: {
                app,
                change: changes.get(appId),
                onOpenDeployment,
            } satisfies AppNodeData,
            type: "appNode",
            ariaLabel: `Open ${app.name}`,
        };
    });
    const sizes = new Map(apps.map((app) => [app.id, { width: NODE_WIDTH, height: nodeHeight(app) }]));
    return { nodes, links, sizes, canvasStacks };
}

/**
 * Everything drawn around the Apps where they are now: the frames, the Internet card and every line on its route,
 * and, with an App open, what stays in focus.
 */
function trafficView(
    {
        apps,
        nodes,
        canvasStacks,
        links,
        sizes,
        projectId,
        environmentId,
        selectedAppId,
    }: {
        apps: AppExtendedModel[];
        nodes: Node[];
        canvasStacks: CanvasStack[];
        links: TrafficLink[];
        sizes: Map<string, { width: number; height: number }>;
        projectId: string;
        environmentId: string;
        selectedAppId: string | undefined;
    },
    cache: { drawn: WeakMap<Node, Node>; routes: RouteCache },
) {
    const frames = frameNodes(canvasStacks, nodes, sizes, { projectId, environmentId });
    const reachedFromInternet = apps.some((app) => app.id === selectedAppId && publicAddresses(app).length > 0);
    const focus = selectedAppId ? trafficPath(selectedAppId, links, reachedFromInternet) : undefined;
    const internet = internetNode(apps, nodes, frames, sizes, focus, selectedAppId);
    const appNodes = nodes.map((node) =>
        withFocus(
            node,
            {
                selected: node.id === selectedAppId,
                className: focus && !focus.has(node.id) ? "fastploy-dimmed" : undefined,
            },
            cache.drawn,
        ),
    );
    const lines = internet?.data.lines ?? [];
    const routes = cachedRoutes(cache.routes, apps, nodes, internet, lines, links);
    return {
        canvasNodes: [...frames, ...(internet ? [internet] : []), ...appNodes],
        edges: trafficEdges(lines, links, selectedAppId, routes, new Map(apps.map(({ id, name }) => [id, name]))),
    };
}

/** The cards and lines as the routes see them, routed quickly while a card is dragged. */
function cachedRoutes(
    cache: RouteCache,
    apps: AppExtendedModel[],
    nodes: Node[],
    internet: Node<InternetData> | undefined,
    lines: InternetLine[],
    links: TrafficLink[],
) {
    const attached = new Map(apps.map((app) => [app.id, app.appType === "APP" ? 0 : app.appVolumes.length]));
    const placed = [
        ...(internet ? [routeNode(internet)] : []),
        ...nodes.map((node) => routeNode(node, attached.get(node.id))),
    ];
    const toRoute = routeLinks(internet?.position, lines, links);
    return cachedRouteEdges(
        cache,
        placed,
        toRoute,
        nodes.some((node) => node.dragging),
    );
}

/**
 * An App's node as drawn: the object drawn last time while its selection and dimming hold, so React
 * Flow renders only the nodes that changed.
 */
function withFocus(node: Node, focus: { selected: boolean; className?: string }, drawn: WeakMap<Node, Node>) {
    const previous = drawn.get(node);
    if (previous?.selected === focus.selected && previous.className === focus.className) return previous;
    const next = { ...node, ...focus };
    drawn.set(node, next);
    return next;
}

/** The Internet card lists this many rows; past that, its last row folds the rest into "N more domains". */
const INTERNET_ROWS = 6;

/** Every public address in the order its App sits, so the lines fan out without crossing, folded past six rows. */
function internetRows(
    apps: AppExtendedModel[],
    order: string[],
    dimmed: (appId: string) => boolean,
): { rows: InternetRow[]; lines: InternetLine[] } {
    const appsById = new Map(apps.map((app) => [app.id, app]));
    const all = order.flatMap((appId) => {
        const app = appsById.get(appId) as AppExtendedModel;
        return publicAddresses(app).map(({ address, status, builtIn }) => ({
            key: `${appId}:${address}`,
            appId,
            appName: app.name,
            address,
            status,
            builtIn,
            dimmed: dimmed(appId),
        }));
    });
    const cut = all.length > INTERNET_ROWS ? INTERNET_ROWS - 1 : all.length;
    const shown: InternetRow[] = all.slice(0, cut);
    const rest = all.slice(cut);
    const lines = [
        ...shown.map(({ appId }, row) => ({ appId, row })),
        ...[...new Set(rest.map(({ appId }) => appId))].map((appId) => ({ appId, row: cut })),
    ];
    if (rest.length)
        shown.push({
            ...rest[0],
            key: "more",
            more: rest.map(({ address }) => address),
            dimmed: rest.every(({ dimmed }) => dimmed),
        });
    return { rows: shown, lines };
}

/** The Internet card beside the public Apps, or nothing when no App has a domain. */
function internetNode(
    apps: AppExtendedModel[],
    nodes: Node[],
    frames: Node[],
    sizes: Map<string, { width: number; height: number }>,
    focus: Set<string> | undefined,
    selectedAppId: string | undefined,
): Node<InternetData & { lines: InternetLine[] }> | undefined {
    const placed = new Map(nodes.map((node) => [node.id, node]));
    const publicApps = apps.filter((app) => publicAddresses(app).length > 0 && placed.has(app.id));
    const left = Math.min(...[...nodes, ...frames].map(({ position }) => position.x));
    const addressCount = publicApps.reduce((sum, app) => sum + publicAddresses(app).length, 0);
    const card = internetCard(
        publicApps.map(({ id }) => {
            const node = placed.get(id) as Node;
            return {
                id,
                position: node.position,
                height: node.measured?.height ?? sizes.get(id)?.height ?? NODE_HEIGHT,
            };
        }),
        left,
        INTERNET_GAP,
        Math.min(addressCount, INTERNET_ROWS),
    );
    if (!card) return undefined;
    const { rows, lines } = internetRows(apps, card.rows, (appId) => Boolean(focus) && appId !== selectedAppId);
    const appsById = new Map(apps.map((app) => [app.id, app]));
    const databaseCount = card.rows.filter((appId) => {
        const app = appsById.get(appId);
        return app?.publicDomain && publicPort(app) !== undefined;
    }).length;
    return {
        id: "INTERNET",
        type: "internetNode",
        position: { x: card.x, y: card.y },
        data: {
            rows,
            lines,
            domainCount: addressCount - databaseCount,
            databaseCount,
            width: card.width,
            height: card.height,
        },
        // Rebuilt from the Apps on every render, so its size and handle are given: its lines draw before React Flow
        // measures it.
        width: card.width,
        height: card.height,
        measured: { width: card.width, height: card.height },
        handles: [{ type: "source", position: Position.Right, x: card.width, y: card.height / 2, width: 1, height: 1 }],
        className: focus && !focus.has("INTERNET") ? "fastploy-dimmed" : undefined,
        draggable: false,
        selectable: false,
        focusable: false,
    };
}

/** A card's height with the Volumes a database hangs under it. */
function nodeHeight(app: AppExtendedModel | undefined) {
    const volumes = app && app.appType !== "APP" ? app.appVolumes.length : 0;
    return NODE_HEIGHT + volumes * ATTACHED_SPACE;
}

/** Stacks with at least one App on this canvas, as the layout helpers take them. */
function toCanvasStacks(
    stacks: NonNullable<ProjectNetworkGraphProps["stacks"]>,
    apps: AppExtendedModel[],
): CanvasStack[] {
    const present = new Set(apps.map(({ id }) => id));
    return stacks
        .map(({ id, name, configurationMode, members }) => ({
            id,
            name,
            imported: configurationMode === "IMPORTED",
            appIds: members.map(({ appId }) => appId).filter((appId) => present.has(appId)),
        }))
        .filter(({ appIds }) => appIds.length > 0);
}

/** Frames drawn behind their Apps, sized from where the Apps are now. */
function frameNodes(
    stacks: CanvasStack[],
    nodes: Node[],
    sizes: Map<string, { width: number; height: number }>,
    environment: EnvironmentRef,
): Node<StackFrameData>[] {
    // The size React Flow measured, so a card taller than the layout's guess (a failed deploy's line, two domains)
    // still sits inside its frame.
    const measured = new Map(nodes.flatMap(({ id, measured }) => (measured?.height ? [[id, measured] as const] : [])));
    const sizeOf = (id: string) => {
        const size = sizes.get(id) ?? { width: NODE_WIDTH, height: NODE_HEIGHT };
        const seen = measured.get(id);
        return seen ? { width: seen.width ?? size.width, height: seen.height ?? size.height } : size;
    };
    return stacks.flatMap((stack) => {
        const rect = stackFrame(stack, nodes, sizeOf);
        if (!rect) return [];
        return [
            {
                id: `stack:${stack.id}`,
                type: "stackFrame",
                position: { x: rect.x, y: rect.y },
                data: {
                    name: stack.name,
                    stackId: stack.id,
                    ...environment,
                    imported: Boolean(stack.imported),
                    appCount: stack.appIds.length,
                    width: rect.width,
                    height: rect.height,
                },
                // Frames are rebuilt from their Apps on every render, so React Flow never measures them
                // itself; without a size it keeps a node hidden.
                width: rect.width,
                height: rect.height,
                measured: { width: rect.width, height: rect.height },
                draggable: false,
                selectable: false,
                focusable: false,
                zIndex: -1,
            },
        ];
    });
}

type SavedPositions = Record<string, { x: number; y: number }>;

function readSavedPositions(storageKey: string): SavedPositions {
    try {
        return JSON.parse(window.localStorage.getItem(storageKey) ?? "{}") as SavedPositions;
    } catch {
        window.localStorage.removeItem(storageKey);
        return {};
    }
}

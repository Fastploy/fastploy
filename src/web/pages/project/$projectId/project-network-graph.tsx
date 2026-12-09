import { IconLock, IconStack2, IconWorld } from "@tabler/icons-react";
import {
    Background,
    BackgroundVariant,
    BaseEdge,
    type Edge,
    type EdgeProps,
    getBezierPath,
    type Node,
    Position,
    ReactFlow,
    type ReactFlowInstance,
    SelectionMode,
    useInternalNode,
    useNodesState,
} from "@xyflow/react";
import {
    memo,
    type MouseEvent as ReactMouseEvent,
    type ReactNode,
    useCallback,
    useEffect,
    useMemo,
    useRef,
    useState,
} from "react";
import { publicPort } from "@/shared/model/public-database.model";
import { GraphControls } from "@/web/components/custom/graph-controls";
import { Link } from "@/web/components/ui/link";
import { CanvasFocus, FirstFit } from "./canvas-viewport";
import "@xyflow/react/dist/style.css";

import type { PendingAppChange } from "@/shared/contracts/app/projects";
import type { AppExtendedModel } from "@/shared/model/app-extended.model";
import { type EnvironmentRef, stackPath } from "@/shared/utils/dashboard-paths.utils";
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from "@/web/components/ui/tooltip";
import { cn } from "@/web/lib/utils/utils";
import { AppNode, type AppNodeData } from "./project-network-app-node";
import {
    type CanvasStack,
    INTERNET_HEADER,
    INTERNET_ROW,
    internetCard,
    layoutBlock,
    layoutStacks,
    NODE_HEIGHT,
    NODE_WIDTH,
    placeWithoutOverlap,
    rectOf,
    STACK_PADDING,
    stackFrame,
    type TrafficEdgeData,
    type TrafficLink,
    trafficEdges,
    trafficEnds,
    trafficPath,
} from "./project-network-graph.utils";
import { StackFrameActions } from "./stack-frame-actions";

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
    /** Right-click on an App card, at the pointer's screen position. */
    onAppContextMenu?: (appId: string, position: { x: number; y: number }) => void;
    /** Opens the App panel on its Deployments, at one deploy when given. */
    onOpenDeployment: (appId: string, deploymentId?: string) => void;
    children?: ReactNode;
}

type InternetRow = { appId: string; appName: string; addresses: string[]; dimmed: boolean };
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

/** What the Internet reaches of an App: its domains, and a public database's address and port. */
function publicAddresses(app: AppExtendedModel): string[] {
    const domains = app.domains.map(({ hostname, pathPrefix }) =>
        pathPrefix === "/" ? hostname : `${hostname}${pathPrefix}`,
    );
    const port = app.publicDomain ? publicPort(app) : undefined;
    return port === undefined ? domains : [...domains, `${app.publicDomain}:${port}`];
}

/**
 * Where the Internet reaches the Environment: every public domain, one row per App, each row the
 * start of that App's line. It follows the public Apps, so it is never dragged on its own.
 */
const InternetNode = memo(function InternetNode({ data }: { data: InternetData }) {
    return (
        <div
            className="overflow-hidden rounded-xl border bg-card shadow-md"
            style={{ width: data.width, height: data.height }}
        >
            <div className="flex items-center gap-3 px-4" style={{ height: INTERNET_HEADER }}>
                <span className="flex size-8 shrink-0 items-center justify-center rounded-lg border bg-surface-input">
                    <IconWorld className="size-4 text-info" aria-hidden="true" />
                </span>
                <div className="min-w-0">
                    <p className="text-heading-14">Internet</p>
                    <p className="text-label-12 tabular-nums text-muted-foreground">{internetSummary(data)}</p>
                </div>
            </div>
            <ul className="border-t" aria-label="Public domains">
                {data.rows.map((row) => (
                    <InternetRowItem key={row.appId} row={row} />
                ))}
            </ul>
        </div>
    );
});

function InternetRowItem({ row }: { row: InternetRow }) {
    return (
        <li
            className={cn("flex items-center gap-2 px-4 transition-opacity duration-base", row.dimmed && "opacity-40")}
            style={{ height: INTERNET_ROW }}
        >
            <IconLock className="size-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />
            <Tooltip>
                <TooltipTrigger asChild>
                    <span className="min-w-0 flex-1 truncate font-mono text-label-12 text-muted-foreground">
                        {row.addresses[0]}
                    </span>
                </TooltipTrigger>
                <TooltipContent side="left">
                    {row.addresses.map((address) => (
                        <p key={address}>{address}</p>
                    ))}
                    <p className="text-muted-foreground">Reaches {row.appName}</p>
                </TooltipContent>
            </Tooltip>
            {row.addresses.length > 1 && (
                <span className="shrink-0 text-label-12 tabular-nums text-muted-foreground">
                    +{row.addresses.length - 1}
                </span>
            )}
        </li>
    );
}

/**
 * A request path: a quiet line, and short pulses that run along it toward the service being called.
 * Every pulse shares one CSS animation, so a busy canvas stays smooth.
 */
function TrafficEdge({ id, source, target, markerEnd, data }: EdgeProps<Edge<TrafficEdgeData>>) {
    const sourceNode = useInternalNode(source);
    const targetNode = useInternalNode(target);
    if (!sourceNode || !targetNode) return null;
    const { sx, sy, sp, tx, ty, tp } = trafficEnds(rectOf(sourceNode), rectOf(targetNode), data?.row);
    const [path] = getBezierPath({
        sourceX: sx,
        sourceY: sy,
        sourcePosition: sp,
        targetX: tx,
        targetY: ty,
        targetPosition: tp,
    });
    return (
        <>
            <BaseEdge id={id} path={path} markerEnd={markerEnd} className="fastploy-traffic-line" />
            <path d={path} fill="none" className="fastploy-traffic-pulse" />
        </>
    );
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
        <div
            className="pointer-events-none rounded-2xl border border-dashed border-stroke-strong bg-surface-hover/30"
            style={{ width: data.width, height: data.height }}
        >
            <div className="pointer-events-auto absolute right-3 top-2.5 flex items-center gap-2 rounded-md border bg-card px-2 py-1 text-label-13 shadow-sm">
                <IconStack2 className="size-4 text-muted-foreground" aria-hidden="true" />
                <span className="text-foreground">{data.name}</span>
                {data.imported ? (
                    <StackFrameActions stack={data} />
                ) : (
                    <Link href={stackPath(data)} className="text-muted-foreground hover:text-foreground">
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
const PRO_OPTIONS = { hideAttribution: true };

/** Room between columns for a line to curve and its pulses to read. */
const COLUMN_GAP = 120;
const ROW_GAP = 44;
const INTERNET_GAP = 136;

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
    onAppContextMenu,
    onOpenDeployment,
    children,
}: ProjectNetworkGraphProps) {
    const { flowRef, handlers } = useCanvasHandlers(onSelectApp, onAppContextMenu);
    const [fitted, setFitted] = useState(false);
    const markFitted = useCallback(() => setFitted(true), []);
    const fitPadding = useMemo(
        () => ({ top: "72px", bottom: "48px", left: "72px", right: `${rightInset + 48}px` }) as const,
        [rightInset],
    );
    const { canvasNodes, edges, onNodesChange, persistLayout, tidyLayout } = useCanvasGraph(
        { apps, stacks, connections, pendingChanges, projectId, environmentId, selectedAppId, onOpenDeployment },
        () => void flowRef.current?.fitView({ padding: fitPadding, maxZoom: 1, duration: 400 }),
    );

    return (
        <div className="relative size-full min-h-0 overflow-hidden bg-background">
            <TooltipProvider delayDuration={300}>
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
                    elementsSelectable
                    selectionOnDrag={false}
                    selectionMode={SelectionMode.Partial}
                    panOnDrag
                    panOnScroll
                    zoomOnDoubleClick={false}
                    multiSelectionKeyCode={MULTI_SELECTION_KEYS}
                    forceColorMode="dark"
                    className={cn("fastploy-canvas", !fitted && "fastploy-canvas-prefit")}
                    proOptions={PRO_OPTIONS}
                    onNodeDragStop={persistLayout}
                    {...handlers}
                    deleteKeyCode={null}
                >
                    <CanvasFocus appId={selectedAppId} rightInset={rightInset} shown={fitted} />
                    <FirstFit onFitted={markFitted} />
                    <Background
                        variant={BackgroundVariant.Dots}
                        gap={22}
                        size={1.25}
                        color="hsl(var(--stroke-strong))"
                    />
                    <GraphControls fitPadding={fitPadding} onTidy={tidyLayout} legend={<CanvasLegend />} />
                </ReactFlow>
            </TooltipProvider>
            {children}
        </div>
    );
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
    fit: () => void,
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
        fit,
    );
    const drawn = useRef(new WeakMap<Node, Node>());
    const view = useMemo(
        () =>
            trafficView(
                { apps, nodes, canvasStacks, links, sizes, projectId, environmentId, selectedAppId },
                drawn.current,
            ),
        [apps, nodes, canvasStacks, links, sizes, projectId, environmentId, selectedAppId],
    );
    return { ...view, onNodesChange, persistLayout, tidyLayout };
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
    return { flowRef, handlers: { onInit, onNodeClick, onPaneClick, onNodeContextMenu } };
}

/**
 * The Apps where they sit: the generated layout, except for Apps the user dragged, which keep their
 * spot in `localStorage` while the rest step aside. Tidying forgets the dragged spots.
 */
function useSavedLayout(
    storageKey: string,
    generatedNodes: Node[],
    sizes: Map<string, { width: number; height: number }>,
    fit: () => void,
) {
    const [nodes, setNodes, onNodesChange] = useNodesState(generatedNodes);

    useEffect(() => {
        const savedPositions = readSavedPositions(storageKey);
        const merged = generatedNodes.map((node) => ({ ...node, position: savedPositions[node.id] ?? node.position }));
        const dragged = new Set(generatedNodes.map(({ id }) => id).filter((id) => savedPositions[id]));
        setNodes(
            placeWithoutOverlap(
                merged,
                dragged,
                ({ id }) => sizes.get(id) ?? { width: NODE_WIDTH, height: NODE_HEIGHT },
            ),
        );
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
        setNodes(generatedNodes);
        window.requestAnimationFrame(fit);
    }, [generatedNodes, setNodes, storageKey, fit]);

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
        sizeOf: () => ({ width: NODE_WIDTH, height: NODE_HEIGHT }),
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
    const sizes = new Map(apps.map((app) => [app.id, { width: NODE_WIDTH, height: NODE_HEIGHT }]));
    return { nodes, links, sizes, canvasStacks };
}

/**
 * Everything drawn around the Apps where they are now: the frames, the Internet card and every line,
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
    drawn: WeakMap<Node, Node>,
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
            drawn,
        ),
    );
    return {
        canvasNodes: [...frames, ...(internet ? [internet] : []), ...appNodes],
        edges: trafficEdges(internet?.data.rows.map(({ appId }) => appId) ?? [], links, selectedAppId),
    };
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

/** The Internet card beside the public Apps, or nothing when no App has a domain. */
function internetNode(
    apps: AppExtendedModel[],
    nodes: Node[],
    frames: Node[],
    sizes: Map<string, { width: number; height: number }>,
    focus: Set<string> | undefined,
    selectedAppId: string | undefined,
): Node<InternetData> | undefined {
    const placed = new Map(nodes.map((node) => [node.id, node.position]));
    const publicApps = apps.filter((app) => publicAddresses(app).length > 0 && placed.has(app.id));
    const left = Math.min(...[...nodes, ...frames].map(({ position }) => position.x));
    const card = internetCard(
        publicApps.map(({ id }) => ({
            id,
            position: placed.get(id) as { x: number; y: number },
            height: sizes.get(id)?.height ?? NODE_HEIGHT,
        })),
        left,
        INTERNET_GAP,
    );
    if (!card) return undefined;
    const appsById = new Map(apps.map((app) => [app.id, app]));
    const databaseCount = card.rows.filter((appId) => {
        const app = appsById.get(appId);
        return app?.publicDomain && publicPort(app) !== undefined;
    }).length;
    const rows = card.rows.map((appId) => {
        const app = appsById.get(appId) as AppExtendedModel;
        return {
            appId,
            appName: app.name,
            addresses: publicAddresses(app),
            dimmed: Boolean(focus) && appId !== selectedAppId,
        };
    });
    return {
        id: "INTERNET",
        type: "internetNode",
        position: { x: card.x, y: card.y },
        data: {
            rows,
            domainCount: rows.reduce((sum, { addresses }) => sum + addresses.length, 0) - databaseCount,
            databaseCount,
            width: card.width,
            height: card.height,
        },
        // Rebuilt from the Apps on every render, so React Flow never measures it; its size and handle are given.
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
    const sizeOf = (id: string) => sizes.get(id) ?? { width: NODE_WIDTH, height: NODE_HEIGHT };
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

function CanvasLegend() {
    return (
        <div className="space-y-3 text-copy-13">
            <p className="text-heading-14">Canvas</p>
            <ul className="space-y-1 text-muted-foreground">
                <li>Drag the canvas or scroll to move around</li>
                <li>Pinch, or hold ⌘ and scroll, to zoom</li>
                <li>Click an App to open it and see only its traffic. Esc closes it</li>
                <li>+ and - zoom, 0 fits every App on screen</li>
            </ul>
            <p className="text-heading-14">Traffic</p>
            <ul className="space-y-1 text-muted-foreground">
                <li className="flex items-center gap-2">
                    <span className="h-0.5 w-5 rounded-full bg-info" aria-hidden="true" /> From the Internet
                </li>
                <li className="flex items-center gap-2">
                    <span className="h-0.5 w-5 rounded-full bg-muted-foreground" aria-hidden="true" /> Connections an
                    App's variables configure
                </li>
            </ul>
        </div>
    );
}

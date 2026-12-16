import { type Edge, type InternalNode, MarkerType, Position, type Viewport } from "@xyflow/react";

/** A card with its label above it, as the design draws them; a database's Volumes hang below this height. */
export const NODE_WIDTH = 252;
export const NODE_HEIGHT = 122;
const EDGE_INSET = 24;

type Rect = { x: number; y: number; width: number; height: number };

/** The Internet card: its label above, then one row per public App inside the card's padding. */
export const INTERNET_WIDTH = 268;
export const INTERNET_HEADER = 30;
export const INTERNET_ROW = 34;
const INTERNET_PADDING = 4;

/** Cards in one column closer than this are neighbours, and a line runs straight between them. */
const NEIGHBOUR_GAP = 80;

/** Where a line meets a card: level with its header, so a Volume strip below never moves it. */
const anchorY = ({ y, height }: Rect) => y + Math.min(height, NODE_HEIGHT) / 2;

export function rectOf(node: InternalNode): Rect {
    return {
        x: node.internals.positionAbsolute.x,
        y: node.internals.positionAbsolute.y,
        width: node.measured.width ?? NODE_WIDTH,
        height: node.measured.height ?? NODE_HEIGHT,
    };
}

/**
 * Where a traffic line starts and ends. It leaves the side that faces its target and enters the side
 * that faces its source, so a line never crosses its own cards. A line from the Internet card leaves
 * its App's row.
 */
export function trafficEnds(source: Rect, target: Rect, row?: number) {
    const sy = row === undefined ? anchorY(source) : source.y + INTERNET_HEADER + row * INTERNET_ROW + INTERNET_ROW / 2;
    const ty = anchorY(target);
    if (target.x >= source.x + source.width)
        return { sx: source.x + source.width, sy, sp: Position.Right, tx: target.x, ty, tp: Position.Left };
    if (target.x + target.width <= source.x)
        return { sx: source.x, sy, sp: Position.Left, tx: target.x + target.width, ty, tp: Position.Right };
    const below = target.y >= source.y;
    const gap = below ? target.y - (source.y + source.height) : source.y - (target.y + target.height);
    // Further apart, a straight drop would cross the cards between them: go around their right side.
    if (gap > NEIGHBOUR_GAP)
        return {
            sx: source.x + source.width,
            sy,
            sp: Position.Right,
            tx: target.x + target.width,
            ty,
            tp: Position.Right,
        };
    const sx = source.x + source.width / 2;
    const tx = target.x + target.width / 2;
    return below
        ? { sx, sy: source.y + source.height, sp: Position.Bottom, tx, ty: target.y, tp: Position.Top }
        : { sx, sy: source.y, sp: Position.Top, tx, ty: target.y + target.height, tp: Position.Bottom };
}

/**
 * The viewport that centres a node in the part of the canvas the panel leaves visible, or undefined when there is no
 * node or canvas to place, or, unless `evenInView`, when the node is already in view there.
 */
export function focusViewport(
    node: InternalNode | undefined,
    { x, y, zoom }: Viewport,
    canvas: { width: number; height: number; rightInset: number },
    evenInView = false,
): Viewport | undefined {
    if (!node || canvas.width <= 0) return undefined;
    const nodeWidth = (node.measured.width ?? NODE_WIDTH) * zoom;
    const nodeHeight = (node.measured.height ?? NODE_HEIGHT) * zoom;
    const left = x + node.internals.positionAbsolute.x * zoom;
    const top = y + node.internals.positionAbsolute.y * zoom;
    const visibleRight = canvas.width - canvas.rightInset;
    const inView =
        left >= EDGE_INSET &&
        top >= EDGE_INSET &&
        left + nodeWidth <= visibleRight - EDGE_INSET &&
        top + nodeHeight <= canvas.height - EDGE_INSET;
    if (inView && !evenInView) return undefined;
    return {
        x: visibleRight / 2 - (node.internals.positionAbsolute.x * zoom + nodeWidth / 2),
        y: canvas.height / 2 - (node.internals.positionAbsolute.y * zoom + nodeHeight / 2),
        zoom,
    };
}

interface PlacedBox {
    id: string;
    position: { x: number; y: number };
}

const PLACEMENT_GAP = 32;

/**
 * Keeps nodes the user placed where they are, and moves every other node straight down past any
 * node it would cover. Without this a new App, or the Internet node after the layout shifts, lands
 * on top of cards the user dragged.
 */
export function placeWithoutOverlap<T extends PlacedBox>(
    nodes: T[],
    fixedIds: ReadonlySet<string>,
    sizeOf: (node: T) => { width: number; height: number },
): T[] {
    const placed = nodes.filter((node) => fixedIds.has(node.id));
    const overlapping = (node: T) => {
        const { width, height } = sizeOf(node);
        return placed.find((other) => {
            const size = sizeOf(other);
            return (
                node.position.x < other.position.x + size.width + PLACEMENT_GAP &&
                other.position.x < node.position.x + width + PLACEMENT_GAP &&
                node.position.y < other.position.y + size.height + PLACEMENT_GAP &&
                other.position.y < node.position.y + height + PLACEMENT_GAP
            );
        });
    };
    return nodes.map((node) => {
        if (fixedIds.has(node.id)) return node;
        let moved = node;
        for (let blocker = overlapping(moved); blocker; blocker = overlapping(moved)) {
            const y = blocker.position.y + sizeOf(blocker).height + PLACEMENT_GAP;
            moved = { ...moved, position: { x: moved.position.x, y } };
        }
        placed.push(moved);
        return moved;
    });
}

export type CanvasStack = { id: string; name: string; appIds: string[]; imported?: boolean };
export type TrafficLink = { source: string; target: string };

/** Room around a Stack's Apps inside its frame; the top also holds the Stack's name. */
export const STACK_PADDING = { top: 44, side: 24, bottom: 24 } as const;

type BlockOptions = {
    sizeOf: (appId: string) => { width: number; height: number };
    isPublic: (appId: string) => boolean;
    isDatabase: (appId: string) => boolean;
    gap: { column: number; row: number };
};

/**
 * Apps in columns by how far a request travels. The first column is where traffic starts: every App
 * the Internet reaches, on top, and every App nobody calls. Each other App sits one column right of
 * its furthest caller, and databases come last. Within a column an App sits near the Apps that call
 * it, so lines cross as little as they can. A cycle stops where it closes.
 */
export function trafficColumns(ids: string[], links: TrafficLink[], options: Omit<BlockOptions, "sizeOf" | "gap">) {
    const inBlock = new Set(ids);
    const callers = new Map<string, string[]>(ids.map((id) => [id, []]));
    for (const { source, target } of links)
        if (source !== target && inBlock.has(source) && inBlock.has(target)) callers.get(target)?.push(source);
    const depth = new Map<string, number>();
    const visiting = new Set<string>();
    const depthOf = (id: string): number => {
        const known = depth.get(id);
        if (known !== undefined) return known;
        if (visiting.has(id) || options.isPublic(id)) return 0;
        visiting.add(id);
        const from = (callers.get(id) ?? []).filter((caller) => !options.isDatabase(caller)).map(depthOf);
        visiting.delete(id);
        const value = from.length ? Math.max(...from) + 1 : 0;
        depth.set(id, value);
        return value;
    };
    const apps = ids.filter((id) => !options.isDatabase(id));
    const databaseColumn = apps.length ? Math.max(...apps.map(depthOf)) + 1 : 0;
    const columns: string[][] = [];
    for (const id of ids) {
        const index = options.isDatabase(id) ? databaseColumn : depthOf(id);
        columns[index] = [...(columns[index] ?? []), id];
    }
    const row = new Map<string, number>();
    return columns
        .filter((column) => column.length > 0)
        .map((column, index) => {
            const key = (id: string) => {
                if (index === 0) return options.isPublic(id) ? 0 : 1;
                const placed = (callers.get(id) ?? []).flatMap((caller) => row.get(caller) ?? []);
                return placed.length ? placed.reduce((sum, value) => sum + value, 0) / placed.length : Infinity;
            };
            const ordered = column
                .map((id, position) => ({ id, position, key: key(id) }))
                .sort((a, b) => a.key - b.key || a.position - b.position)
                .map(({ id }) => id);
            for (const [position, id] of ordered.entries()) row.set(id, position);
            return ordered;
        });
}

/** Positions for one block of Apps laid out in traffic columns from `origin`, and the block's size. */
export function layoutBlock(
    ids: string[],
    links: TrafficLink[],
    origin: { x: number; y: number },
    options: BlockOptions,
) {
    const positions = new Map<string, { x: number; y: number }>();
    let width = 0;
    let height = 0;
    for (const [index, column] of trafficColumns(ids, links, options).entries()) {
        const x = origin.x + index * (NODE_WIDTH + options.gap.column);
        let y = origin.y;
        for (const id of column) {
            positions.set(id, { x, y });
            y += options.sizeOf(id).height + options.gap.row;
        }
        width = x + NODE_WIDTH - origin.x;
        height = Math.max(height, y - options.gap.row - origin.y);
    }
    return { positions, width, height };
}

/** Each Stack as one block of traffic columns inside its frame, one Stack under the next from `top`. */
export function layoutStacks(
    stacks: CanvasStack[],
    startX: number,
    top: number,
    links: TrafficLink[],
    options: BlockOptions & { gap: { stack: number } },
): { positions: Map<string, { x: number; y: number }>; bottom: number } {
    const positions = new Map<string, { x: number; y: number }>();
    let y = top;
    for (const stack of stacks) {
        const origin = { x: startX + STACK_PADDING.side, y: y + STACK_PADDING.top };
        const block = layoutBlock(stack.appIds, links, origin, options);
        for (const [id, position] of block.positions) positions.set(id, position);
        y = origin.y + block.height + STACK_PADDING.bottom + options.gap.stack;
    }
    return { positions, bottom: y };
}

/**
 * The Internet card beside the public Apps: `gap` left of everything on the canvas, centred on them,
 * with one row per App in the order they sit, so its lines fan out without crossing.
 */
export function internetCard(
    publicApps: { id: string; position: { x: number; y: number }; height: number }[],
    left: number,
    gap: number,
) {
    if (publicApps.length === 0) return undefined;
    const centre = (app: (typeof publicApps)[number]) => app.position.y + Math.min(app.height, NODE_HEIGHT) / 2;
    const rows = [...publicApps].sort((a, b) => centre(a) - centre(b));
    const height = INTERNET_HEADER + rows.length * INTERNET_ROW + INTERNET_PADDING;
    const middle = (centre(rows[0]) + centre(rows[rows.length - 1])) / 2;
    return {
        x: left - gap - INTERNET_WIDTH,
        y: middle - height / 2,
        width: INTERNET_WIDTH,
        height,
        rows: rows.map(({ id }) => id),
    };
}

/** The frame around a Stack's Apps where they are now, so it follows a dragged card. */
export function stackFrame(
    stack: CanvasStack,
    nodes: { id: string; position: { x: number; y: number } }[],
    sizeOf: (id: string) => { width: number; height: number },
): Rect | undefined {
    const appIds = new Set(stack.appIds);
    const members = nodes.filter(({ id }) => appIds.has(id));
    if (members.length === 0) return undefined;
    const left = Math.min(...members.map(({ position }) => position.x));
    const topEdge = Math.min(...members.map(({ position }) => position.y));
    const right = Math.max(...members.map(({ id, position }) => position.x + sizeOf(id).width));
    const bottom = Math.max(...members.map(({ id, position }) => position.y + sizeOf(id).height));
    return {
        x: left - STACK_PADDING.side,
        y: topEdge - STACK_PADDING.top,
        width: right - left + STACK_PADDING.side * 2,
        height: bottom - topEdge + STACK_PADDING.top + STACK_PADDING.bottom,
    };
}

/** An open App, the Apps it calls and the Apps that call it, and the Internet when it is public. */
export function trafficPath(appId: string, links: TrafficLink[], reachedFromInternet: boolean) {
    const path = new Set([appId]);
    for (const { source, target } of links) {
        if (source === appId) path.add(target);
        if (target === appId) path.add(source);
    }
    if (reachedFromInternet) path.add("INTERNET");
    return path;
}

export type TrafficEdgeData = { row?: number };
const TRAFFIC_COLOR = { public: "var(--accent)", private: "var(--edge)" } as const;

/**
 * A line from the Internet card's row to each public App, and one for every call between Apps. With
 * an App open, its own lines stand out and the others fade.
 */
export function trafficEdges(
    internetRows: string[],
    links: TrafficLink[],
    selectedAppId: string | undefined,
): Edge<TrafficEdgeData>[] {
    const edge = (id: string, source: string, target: string, kind: "public" | "private", row?: number) => {
        const onPath = source === selectedAppId || target === selectedAppId;
        const focus = selectedAppId ? ` fastploy-edge-${onPath ? "focused" : "dimmed"}` : "";
        return {
            id,
            source,
            target,
            type: "traffic",
            data: { row },
            className: `fastploy-edge-${kind}${focus}`,
            markerEnd: { type: MarkerType.ArrowClosed, width: 14, height: 14, color: TRAFFIC_COLOR[kind] },
        };
    };
    return [
        ...internetRows.map((appId, row) => edge(`INTERNET-${appId}`, "INTERNET", appId, "public", row)),
        ...links.map(({ source, target }) => edge(`internal-${source}-${target}`, source, target, "private")),
    ];
}

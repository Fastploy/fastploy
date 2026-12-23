import {
    type Edge,
    getViewportForBounds,
    type InternalNode,
    type Node,
    type ReactFlowInstance,
    type Viewport,
} from "@xyflow/react";
import type { Route, RouteLink, RouteNode } from "./canvas-edge-routing.utils";

/** A card with its label above it, as the design draws them; a database's Volumes hang below this height. */
export const NODE_WIDTH = 252;
export const NODE_HEIGHT = 122;
const EDGE_INSET = 24;

type Rect = { x: number; y: number; width: number; height: number };

/** The Internet card: its label above, then one row per public domain inside the card's padding. */
export const INTERNET_WIDTH = 268;
export const INTERNET_HEADER = 30;
export const INTERNET_ROW = 34;
const INTERNET_PADDING = 4;

/** The room a fit leaves around the Apps on a desktop: the zoom bar and dock below them. */
const DESKTOP_ROOM = { top: 72, right: 48, bottom: 88, left: 72 };
/** A phone shows only the zoom bar and New, so its narrow canvas keeps the Apps as large as it can. */
const PHONE_ROOM = { top: 24, right: 16, bottom: 72, left: 16 };

/**
 * How a fit frames the Apps: the room around them, with the panel's width added on the right. A fit never zooms in
 * past 105%; a Project too big at the floor zoom starts `startLeft` from the canvas's left edge.
 */
export function canvasFit(rightInset: number, phone: boolean) {
    const room = phone ? PHONE_ROOM : DESKTOP_ROOM;
    return {
        room: { ...room, right: room.right + rightInset },
        panel: rightInset,
        maxZoom: 1.05,
        startLeft: phone ? 16 : 24,
    };
}

/** Below this width beside the panel, cards stay readable down to 65% rather than 75%, as the design fits. */
const NARROW_CANVAS = 760;

/** How far out a fit may zoom: as far as cards stay readable on a canvas this wide beside the panel. */
export function fitFloor(canvasWidth: number, fit: CanvasFit) {
    return canvasWidth - fit.panel > NARROW_CANVAS ? 0.75 : 0.65;
}

export type CanvasFit = ReturnType<typeof canvasFit>;

/**
 * The viewport a fit lands on: the Apps centred in the room the fit leaves. A Project still too big for that room at
 * the floor zoom starts at its beginning, the Internet at the top left, rather than cut on both sides, as the design
 * fits.
 */
export function fitViewport(bounds: Rect, canvas: { width: number; height: number }, fit: CanvasFit): Viewport {
    const { room } = fit;
    const padding = {
        top: `${room.top}px`,
        right: `${room.right}px`,
        bottom: `${room.bottom}px`,
        left: `${room.left}px`,
    } as const;
    const centred = getViewportForBounds(
        bounds,
        canvas.width,
        canvas.height,
        fitFloor(canvas.width, fit),
        fit.maxZoom,
        padding,
    );
    const { zoom } = centred;
    const tooWide = bounds.width * zoom > canvas.width - room.left - room.right;
    const tooTall = bounds.height * zoom > canvas.height - room.top - room.bottom;
    return {
        x: tooWide ? fit.startLeft - bounds.x * zoom : centred.x,
        y: tooTall ? room.top - bounds.y * zoom : centred.y,
        zoom,
    };
}

/** Moves the canvas to the fit of its shown nodes, over `duration` milliseconds; with nothing to fit it stays. */
export function fitCanvas(
    flow: Pick<ReactFlowInstance<Node, Edge>, "getNodes" | "getNodesBounds" | "setViewport">,
    canvas: { width: number; height: number },
    fit: CanvasFit,
    duration = 0,
) {
    const nodes = flow.getNodes().filter(({ hidden }) => !hidden);
    if (nodes.length === 0 || canvas.width <= 0 || canvas.height <= 0) return;
    void flow.setViewport(fitViewport(flow.getNodesBounds(nodes), canvas, fit), { duration });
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

/**
 * The next nodes with the size React Flow measured for each last time. React Flow hides a node it has no size for
 * until it measures it, so a node rebuilt without one, as on every change the canvas reads, would blink out for a frame.
 */
export function keepMeasured<T extends { id: string; measured?: { width?: number; height?: number } }>(
    next: T[],
    current: T[],
): T[] {
    const measured = new Map(current.flatMap(({ id, measured }) => (measured ? [[id, measured] as const] : [])));
    return next.map((node) => {
        const size = node.measured ?? measured.get(node.id);
        return size ? { ...node, measured: size } : node;
    });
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
    /** Between two columns of Apps, and under each card. */
    gap: { column: number; row: number };
};

/**
 * The design's columns (canvas.js `layout`): the Apps the Internet reaches, then the private Apps, then the databases.
 * Within a column an App sits near the Apps that call it, so lines cross as little as they can.
 */
export function trafficLayers(ids: string[], links: TrafficLink[], options: Omit<BlockOptions, "sizeOf" | "gap">) {
    const inBlock = new Set(ids);
    const callers = new Map<string, string[]>(ids.map((id) => [id, []]));
    for (const { source, target } of links)
        if (source !== target && inBlock.has(source) && inBlock.has(target)) callers.get(target)?.push(source);
    const kind = (id: string) => (options.isDatabase(id) ? 2 : options.isPublic(id) ? 0 : 1);
    const layers = [0, 1, 2].map((layer) => ids.filter((id) => kind(id) === layer)).filter((layer) => layer.length);
    const row = new Map<string, number>();
    return layers.map((layer, index) => {
        const key = (id: string) => {
            const placed = (callers.get(id) ?? []).flatMap((caller) => row.get(caller) ?? []);
            return index === 0 || !placed.length
                ? Infinity
                : placed.reduce((sum, value) => sum + value, 0) / placed.length;
        };
        const ordered = layer
            .map((id, position) => ({ id, position, key: key(id) }))
            .sort((a, b) => a.key - b.key || a.position - b.position)
            .map(({ id }) => id);
        for (const [position, id] of ordered.entries()) row.set(id, position);
        return ordered;
    });
}

/** Wrapped columns of one kind of App sit this close; the canvas the rows are chosen for, less its HUD. */
const WRAP_GAP = 64;
const FIT_VIEW = { width: 1300, height: 690 };

/**
 * Positions for one block of Apps laid out in the design's columns from `origin`, and the block's size. A column that
 * holds many Apps wraps into several, with the row count whose grid best fits the canvas, so twenty Apps read as a
 * tidy grid instead of a tall stack.
 */
export function layoutBlock(
    ids: string[],
    links: TrafficLink[],
    origin: { x: number; y: number },
    options: BlockOptions,
) {
    const positions = new Map<string, { x: number; y: number }>();
    const layers = trafficLayers(ids, links, options);
    if (layers.length === 0) return { positions, width: 0, height: 0 };
    const pitch = Math.max(...ids.map((id) => options.sizeOf(id).height)) + options.gap.row;
    const dims = (rows: number) => {
        const cols = layers.map((layer) => Math.ceil(layer.length / rows));
        const width =
            cols.reduce((sum, count) => sum + count * NODE_WIDTH + (count - 1) * WRAP_GAP, 0) +
            (layers.length - 1) * options.gap.column;
        return { rows, cols, score: Math.min(FIT_VIEW.width / width, FIT_VIEW.height / (rows * pitch)) };
    };
    const most = Math.max(...layers.map((layer) => layer.length));
    let best = dims(most);
    for (let rows = 2; rows < most; rows++) {
        const next = dims(rows);
        if (next.score > best.score + 0.01) best = next;
    }
    const totalHeight = best.rows * pitch;
    let x = origin.x;
    for (const [index, layer] of layers.entries()) {
        // Wrapped columns of one layer share a top edge; the layer as a whole is centred.
        const top = origin.y + (totalHeight - Math.min(layer.length, best.rows) * pitch) / 2;
        for (let column = 0; column < best.cols[index]; column++) {
            for (const [k, id] of layer.slice(column * best.rows, (column + 1) * best.rows).entries())
                positions.set(id, { x, y: top + k * pitch });
            x += NODE_WIDTH + (column < best.cols[index] - 1 ? WRAP_GAP : 0);
        }
        x += options.gap.column;
    }
    return { positions, width: x - options.gap.column - origin.x, height: totalHeight - options.gap.row };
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
    rowCount = publicApps.length,
) {
    if (publicApps.length === 0) return undefined;
    const centre = (app: (typeof publicApps)[number]) => app.position.y + Math.min(app.height, NODE_HEIGHT) / 2;
    const rows = [...publicApps].sort((a, b) => centre(a) - centre(b));
    const height = INTERNET_HEADER + rowCount * INTERNET_ROW + INTERNET_PADDING;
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

export type TrafficEdgeData = {
    route?: Route;
    /** With an App open: whether the line is one of its own. */
    onPath?: boolean;
};
/** One line the Internet card sends: from a domain row, the `row`-th, to the App it reaches. */
export type InternetLine = { appId: string; row: number };

/** Where a node's card part sits: under its 18px label and 6px gap, above the Volumes a database hangs under it. */
const LABEL_SPACE = 24;
export const ATTACHED_SPACE = 32;
/** A domain row's centre on the Internet card: past the card's 6px padding, each row 32px and 2px apart. */
const internetRowCentre = (top: number, row: number) => top + LABEL_SPACE + 6 + row * INTERNET_ROW + 16;

type PlacedNode = {
    id: string;
    position: { x: number; y: number };
    measured?: { width?: number; height?: number };
    width?: number;
    height?: number;
};

/** A node as the routes see it, from where it is and the size React Flow measured, else the one it was given. */
export function routeNode(node: PlacedNode, attached = 0): RouteNode {
    const width = node.measured?.width ?? node.width ?? NODE_WIDTH;
    const height = node.measured?.height ?? node.height ?? NODE_HEIGHT;
    const top = node.position.y + LABEL_SPACE;
    const cardHeight = Math.max(0, height - LABEL_SPACE - attached * ATTACHED_SPACE);
    return {
        id: node.id,
        l: node.position.x,
        r: node.position.x + width,
        t: node.position.y,
        b: node.position.y + height,
        out: node.position.x + width,
        h: cardHeight,
        mid: top + cardHeight / 2,
    };
}

/** The lines to route: one from each of the Internet card's rows, one for every call between Apps. */
export function routeLinks(internet: { y: number } | undefined, lines: InternetLine[], links: TrafficLink[]) {
    return [
        ...(internet
            ? lines.map(({ appId, row }) => ({
                  id: internetEdgeId(appId, row),
                  source: "INTERNET",
                  target: appId,
                  pub: true,
                  rowY: internetRowCentre(internet.y, row),
              }))
            : []),
        ...links.map(({ source, target }) => ({ id: internalEdgeId(source, target), source, target, pub: false })),
    ] satisfies RouteLink[];
}

const internetEdgeId = (appId: string, row: number) => `INTERNET-${appId}-${row}`;
const internalEdgeId = (source: string, target: string) => `internal-${source}-${target}`;

/**
 * A line from each of the Internet card's rows to the App it reaches, and one for every call between Apps, each on its
 * route and named for a screen reader. With an App open, its own lines stand out and the others fade.
 */
export function trafficEdges(
    lines: InternetLine[],
    links: TrafficLink[],
    selectedAppId: string | undefined,
    routes: Map<string, Route>,
    names: Map<string, string>,
): Edge<TrafficEdgeData>[] {
    const edge = (id: string, source: string, target: string, kind: "public" | "private") => {
        const onPath = source === selectedAppId || target === selectedAppId;
        const focus = selectedAppId ? ` fastploy-edge-${onPath ? "focused" : "dimmed"}` : "";
        return {
            id,
            source,
            target,
            type: "traffic",
            ariaLabel:
                kind === "public"
                    ? `Traffic from the Internet to ${names.get(target)}`
                    : `Traffic from ${names.get(source)} to ${names.get(target)}`,
            data: { route: routes.get(id), onPath: selectedAppId ? onPath : undefined },
            className: `fastploy-edge-${kind}${focus}`,
        };
    };
    // Domains folded into one row share one line per App.
    const seen = new Set<string>();
    const internet = lines.flatMap(({ appId, row }) => {
        const id = internetEdgeId(appId, row);
        if (!routes.has(id) || seen.has(id)) return [];
        seen.add(id);
        return [edge(id, "INTERNET", appId, "public")];
    });
    return [
        ...internet,
        ...links.map(({ source, target }) => edge(internalEdgeId(source, target), source, target, "private")),
    ];
}

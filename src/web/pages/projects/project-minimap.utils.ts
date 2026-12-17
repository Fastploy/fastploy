import type { CellState } from "@/web/lib/utils/app-state.utils";
import {
    INTERNET_ROW,
    internetCard,
    layoutBlock,
    NODE_WIDTH,
    type TrafficLink,
} from "@/web/pages/project/$projectId/project-network-graph.utils";

/** The canvas's spacing (project-network-graph.tsx), so the miniature has the canvas's shape. */
const GAP = { column: 120, row: 72 };
const INTERNET_GAP = 136;
/**
 * The design's miniature draws a card taller than the canvas does (projects.html), so its few bars read at this size;
 * the Internet card takes a header and its rows' padding the same way.
 */
const CARD_HEIGHT = 150;
const INTERNET_FRAME = 56;
/** Where the Internet card's first row starts, and how tall its pill is. */
export const INTERNET_FIRST_ROW = 40;
export const INTERNET_PILL = 22;

type MinimapApp = { id: string; cell: CellState; public: boolean; database: boolean };

type Box = { x: number; y: number; width: number; height: number };

type MinimapNode = Box & { id: string; cell: CellState };

type Minimap = {
    nodes: MinimapNode[];
    /** The Internet card beside the public Apps, with one row per App it reaches. */
    internet?: Box & { rows: string[] };
    /** Each line as an SVG path; `public` lines start at the Internet card. */
    edges: { key: string; path: string; public: boolean }[];
    viewBox: string;
};

/** Room around the drawing, in canvas units, so no card touches the preview's edge. */
const PAD = 50;
/**
 * The least the preview shows, in canvas units: a Project of one or two Apps draws them at the size the design's
 * three-column Projects do, rather than one card filling the preview.
 */
const MIN_VIEW = { width: 1000, height: 480 };

/** The boxes with room around them, widened about their centre to the least the preview shows. */
function viewBoxAround(boxes: Box[]) {
    const left = Math.min(...boxes.map(({ x }) => x)) - PAD;
    const top = Math.min(...boxes.map(({ y }) => y)) - PAD;
    const width = Math.max(...boxes.map(({ x, width }) => x + width)) + PAD - left;
    const height = Math.max(...boxes.map(({ y, height }) => y + height)) + PAD - top;
    const shown = { width: Math.max(width, MIN_VIEW.width), height: Math.max(height, MIN_VIEW.height) };
    return [left - (shown.width - width) / 2, top - (shown.height - height) / 2, shown.width, shown.height].join(" ");
}

const curve = (x1: number, y1: number, x2: number, y2: number) => {
    const bend = Math.max(60, (x2 - x1) / 2);
    return `M${x1} ${y1} C${x1 + bend} ${y1} ${x2 - bend} ${y2} ${x2} ${y2}`;
};

const middle = (node: MinimapNode) => node.y + node.height / 2;

/** A line from the right of one card to the left of the next, as the canvas's traffic lines run. */
function line(from: MinimapNode | undefined, to: MinimapNode | undefined) {
    if (!from || !to) return [];
    return [
        { key: `${from.id}:${to.id}`, path: curve(from.x + from.width, middle(from), to.x, middle(to)), public: false },
    ];
}

/** One line from each of the Internet card's rows to its App. */
function internetEdges(card: Box & { rows: string[] }, at: Map<string, MinimapNode>) {
    return card.rows.flatMap((id, row) => {
        const target = at.get(id);
        if (!target) return [];
        const y = card.y + INTERNET_FIRST_ROW + row * INTERNET_ROW + INTERNET_PILL / 2;
        return [{ key: `internet:${id}`, path: curve(card.x + card.width, y, target.x, middle(target)), public: true }];
    });
}

/** The canvas's Internet card where the canvas puts it, as tall as the design's miniature draws it. */
function internetOf(publicNodes: MinimapNode[]) {
    const card = internetCard(
        publicNodes.map(({ id, x, y }) => ({ id, position: { x, y }, height: CARD_HEIGHT })),
        0,
        INTERNET_GAP,
    );
    if (!card) return undefined;
    const height = INTERNET_FRAME + card.rows.length * INTERNET_ROW;
    return { ...card, y: card.y + card.height / 2 - height / 2, height };
}

/**
 * One Environment's canvas drawn small: its Apps where the canvas lays them out (traffic columns, databases last), the
 * Internet card beside the public ones, and the lines between them. Apps dragged on the canvas are remembered only in
 * that browser, so the preview always draws the generated layout. Nothing for an Environment without Apps.
 */
export function minimapLayout(apps: MinimapApp[], links: TrafficLink[]): Minimap | undefined {
    if (apps.length === 0) return undefined;
    const byId = new Map(apps.map((app) => [app.id, app]));
    const known = links.filter(({ source, target }) => byId.has(source) && byId.has(target) && source !== target);
    const { positions } = layoutBlock(
        apps.map(({ id }) => id),
        known,
        { x: 0, y: 0 },
        {
            sizeOf: () => ({ width: NODE_WIDTH, height: CARD_HEIGHT }),
            isPublic: (id) => byId.get(id)?.public === true,
            isDatabase: (id) => byId.get(id)?.database === true,
            gap: GAP,
        },
    );
    const nodes = apps.map(({ id, cell }) => {
        const { x, y } = positions.get(id) ?? { x: 0, y: 0 };
        return { id, cell, x, y, width: NODE_WIDTH, height: CARD_HEIGHT };
    });
    const at = new Map(nodes.map((node) => [node.id, node]));
    const card = internetOf(nodes.filter(({ id }) => byId.get(id)?.public));
    const edges = [
        ...(card ? internetEdges(card, at) : []),
        ...known.flatMap(({ source, target }) => line(at.get(source), at.get(target))),
    ];
    return { nodes, internet: card, edges, viewBox: viewBoxAround([...nodes, ...(card ? [card] : [])]) };
}

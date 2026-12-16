import { type InternalNode, Position } from "@xyflow/react";
import {
    focusViewport,
    INTERNET_HEADER,
    INTERNET_ROW,
    INTERNET_WIDTH,
    internetCard,
    layoutStacks,
    NODE_HEIGHT,
    NODE_WIDTH,
    placeWithoutOverlap,
    rectOf,
    STACK_PADDING,
    stackFrame,
    trafficColumns,
    trafficEdges,
    trafficEnds,
    trafficPath,
} from "./project-network-graph.utils";

const node = (x: number, y: number, width?: number, height?: number) =>
    ({ measured: { width, height }, internals: { positionAbsolute: { x, y } } }) as unknown as InternalNode;

describe("trafficEnds", () => {
    const card = (x: number, y: number, height = NODE_HEIGHT) => ({ x, y, width: 300, height });

    it("leaves the side facing the target and enters the side facing the source, level with the headers", () => {
        expect(trafficEnds(card(0, 0), card(500, 100, 165))).toEqual({
            sx: 300,
            sy: NODE_HEIGHT / 2,
            sp: Position.Right,
            tx: 500,
            ty: 100 + NODE_HEIGHT / 2,
            tp: Position.Left,
        });
        expect(trafficEnds(card(500, 0), card(0, 0))).toMatchObject({
            sx: 500,
            sp: Position.Left,
            tx: 300,
            tp: Position.Right,
        });
    });

    it("goes straight down or up to a neighbour in one column, and around the cards between further apart", () => {
        expect(trafficEnds(card(0, 0), card(100, 168))).toEqual({
            sx: 150,
            sy: NODE_HEIGHT,
            sp: Position.Bottom,
            tx: 250,
            ty: 168,
            tp: Position.Top,
        });
        expect(trafficEnds(card(0, 168), card(0, 0))).toMatchObject({ sy: 168, sp: Position.Top, ty: NODE_HEIGHT });
        expect(trafficEnds(card(0, 0), card(0, 500))).toMatchObject({
            sx: 300,
            sp: Position.Right,
            tx: 300,
            tp: Position.Right,
        });
    });

    it("starts a line from the Internet at its App's row", () => {
        expect(trafficEnds({ x: 0, y: 0, width: INTERNET_WIDTH, height: 200 }, card(500, 0), 2)).toMatchObject({
            sx: INTERNET_WIDTH,
            sy: INTERNET_HEADER + 2 * INTERNET_ROW + INTERNET_ROW / 2,
        });
    });

    it("reads a measured node, and the card size before it is measured", () => {
        expect(rectOf(node(10, 20, 100, 50))).toEqual({ x: 10, y: 20, width: 100, height: 50 });
        expect(rectOf(node(0, 0))).toEqual({ x: 0, y: 0, width: NODE_WIDTH, height: NODE_HEIGHT });
    });
});

describe("trafficColumns", () => {
    const options = {
        isPublic: (id: string) => ["web", "echo"].includes(id),
        isDatabase: (id: string) => id.startsWith("db"),
    };

    it("orders columns by how far a request travels, with databases last", () => {
        const links = [
            { source: "web", target: "api" },
            { source: "api", target: "db" },
            { source: "worker", target: "db-cache" },
            { source: "api", target: "db-cache" },
        ];
        expect(trafficColumns(["worker", "db", "api", "echo", "web", "db-cache", "db-lonely"], links, options)).toEqual(
            [["echo", "web", "worker"], ["api"], ["db", "db-cache", "db-lonely"]],
        );
    });

    it("places an App near its callers, and survives a cycle and links from outside the block", () => {
        const links = [
            { source: "a", target: "y" },
            { source: "b", target: "x" },
            { source: "x", target: "b" },
            { source: "outside", target: "a" },
        ];
        // b and x call each other: the cycle closes at b, which lands right of x.
        expect(trafficColumns(["a", "b", "x", "y"], links, options)).toEqual([["a"], ["y", "x"], ["b"]]);
        expect(trafficColumns([], [], options)).toEqual([]);
        expect(trafficColumns(["db"], [], options)).toEqual([["db"]]);
    });
});

describe("internetCard", () => {
    const app = (id: string, y: number, height = NODE_HEIGHT) => ({ id, position: { x: 0, y }, height });

    it("sits left of the canvas, centred on the public Apps, with their rows in the order they sit", () => {
        const card = internetCard([app("api", 400, 165), app("web", 0)], 0, 100);
        const height = INTERNET_HEADER + 2 * INTERNET_ROW + 4;
        expect(card).toEqual({
            x: -100 - INTERNET_WIDTH,
            y: (NODE_HEIGHT / 2 + 400 + NODE_HEIGHT / 2) / 2 - height / 2,
            width: INTERNET_WIDTH,
            height,
            rows: ["web", "api"],
        });
        expect(internetCard([], 0, 100)).toBeUndefined();
    });
});

describe("focusViewport", () => {
    const canvas = { width: 1000, height: 600, rightInset: 400 };

    it("does nothing without a node or before the canvas has a size", () => {
        expect(focusViewport(undefined, { x: 0, y: 0, zoom: 1 }, canvas)).toBeUndefined();
        expect(focusViewport(node(500, 100), { x: 0, y: 0, zoom: 1 }, { ...canvas, width: 0 })).toBeUndefined();
    });

    it("leaves a node alone when it is visible beside the panel", () => {
        expect(focusViewport(node(100, 100, 300, 124), { x: 0, y: 0, zoom: 1 }, canvas)).toBeUndefined();
    });

    it("centres a visible node too when asked, as the hidden canvas does on every resize", () => {
        expect(focusViewport(node(100, 100, 300, 124), { x: 0, y: 0, zoom: 1 }, canvas, true)).toEqual({
            x: 300 - 250,
            y: 300 - 162,
            zoom: 1,
        });
    });

    it("centres a node hidden behind the panel in the visible part, keeping the zoom", () => {
        expect(focusViewport(node(500, 100, 300, 124), { x: 0, y: 0, zoom: 1 }, canvas)).toEqual({
            x: 300 - 650,
            y: 300 - 162,
            zoom: 1,
        });
    });

    it("uses the default card size for nodes not yet measured", () => {
        expect(focusViewport(node(0, 0), { x: 0, y: 0, zoom: 0.5 }, canvas)).toEqual({
            x: 300 - NODE_WIDTH / 4,
            y: 300 - NODE_HEIGHT / 4,
            zoom: 0.5,
        });
    });
});

describe("placeWithoutOverlap", () => {
    const size = () => ({ width: 100, height: 50 });
    const box = (id: string, x: number, y: number) => ({ id, position: { x, y } });

    it("keeps placed nodes and moves a new node below the one it would cover", () => {
        const nodes = [box("dragged", 0, 0), box("new", 20, 10)];
        expect(placeWithoutOverlap(nodes, new Set(["dragged"]), size)).toEqual([
            box("dragged", 0, 0),
            box("new", 20, 82),
        ]);
    });

    it("keeps moving down past every node in the way, including nodes it already moved", () => {
        const nodes = [box("a", 0, 0), box("b", 0, 82), box("first", 0, 0), box("second", 0, 0)];
        const placed = placeWithoutOverlap(nodes, new Set(["a", "b"]), size);
        expect(placed.map(({ position }) => position.y)).toEqual([0, 82, 164, 246]);
    });

    it("leaves nodes that are clear of each other alone", () => {
        const nodes = [box("a", 0, 0), box("b", 300, 0)];
        expect(placeWithoutOverlap(nodes, new Set(["a"]), size)).toEqual(nodes);
    });
});

describe("Stacks on the canvas", () => {
    const size = () => ({ width: NODE_WIDTH, height: 100 });

    it("lays each Stack out in traffic columns inside its frame, one Stack under the next", () => {
        const { positions, bottom } = layoutStacks(
            [
                { id: "s", name: "shop", appIds: ["db", "web"] },
                { id: "t", name: "blog", appIds: ["blog"] },
            ],
            0,
            0,
            [{ source: "web", target: "db" }],
            {
                sizeOf: size,
                isPublic: (appId) => appId === "web",
                isDatabase: (appId) => appId === "db",
                gap: { column: 50, row: 40, stack: 70 },
            },
        );
        expect(positions.get("web")).toEqual({ x: STACK_PADDING.side, y: STACK_PADDING.top });
        expect(positions.get("db")).toEqual({ x: STACK_PADDING.side + NODE_WIDTH + 50, y: STACK_PADDING.top });
        const second = STACK_PADDING.top + 100 + STACK_PADDING.bottom + 70;
        expect(positions.get("blog")).toEqual({ x: STACK_PADDING.side, y: second + STACK_PADDING.top });
        expect(bottom).toBe(second + STACK_PADDING.top + 100 + STACK_PADDING.bottom + 70);
    });

    it("frames a Stack's Apps where they are, and nothing when none are on the canvas", () => {
        const stack = { id: "s", name: "shop", appIds: ["web", "cache"] };
        const nodes = [
            { id: "web", position: { x: 100, y: 100 } },
            { id: "cache", position: { x: 500, y: 300 } },
            { id: "other", position: { x: 0, y: 0 } },
        ];
        expect(stackFrame(stack, nodes, size)).toEqual({
            x: 100 - STACK_PADDING.side,
            y: 100 - STACK_PADDING.top,
            width: 500 + NODE_WIDTH - 100 + STACK_PADDING.side * 2,
            height: 300 + 100 - 100 + STACK_PADDING.top + STACK_PADDING.bottom,
        });
        expect(stackFrame({ ...stack, appIds: ["gone"] }, nodes, size)).toBeUndefined();
    });
});

describe("traffic focus", () => {
    const links = [
        { source: "web", target: "api" },
        { source: "api", target: "db" },
        { source: "worker", target: "db" },
    ];

    it("keeps an open App with its callers and callees, and the Internet when it is public", () => {
        expect(trafficPath("api", links, true)).toEqual(new Set(["api", "web", "db", "INTERNET"]));
        expect(trafficPath("worker", links, false)).toEqual(new Set(["worker", "db"]));
    });

    it("draws public lines from their rows and private lines between Apps, fading the lines off the open App", () => {
        const edges = trafficEdges(["web", "api"], links, "api");
        expect(edges.map(({ id, data, className }) => [id, data?.row, className])).toEqual([
            ["INTERNET-web", 0, "fastploy-edge-public fastploy-edge-dimmed"],
            ["INTERNET-api", 1, "fastploy-edge-public fastploy-edge-focused"],
            ["internal-web-api", undefined, "fastploy-edge-private fastploy-edge-focused"],
            ["internal-api-db", undefined, "fastploy-edge-private fastploy-edge-focused"],
            ["internal-worker-db", undefined, "fastploy-edge-private fastploy-edge-dimmed"],
        ]);
        expect(trafficEdges(["web"], [], undefined)).toMatchObject([
            { source: "INTERNET", target: "web", type: "traffic", className: "fastploy-edge-public" },
        ]);
    });
});

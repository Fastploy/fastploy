import type { InternalNode } from "@xyflow/react";
import {
    ATTACHED_SPACE,
    canvasFit,
    fitFloor,
    fitViewport,
    focusViewport,
    INTERNET_HEADER,
    INTERNET_ROW,
    INTERNET_WIDTH,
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
    trafficEdges,
    trafficLayers,
    trafficPath,
} from "./project-network-graph.utils";

const node = (x: number, y: number, width?: number, height?: number) =>
    ({ measured: { width, height }, internals: { positionAbsolute: { x, y } } }) as unknown as InternalNode;

describe("trafficLayers", () => {
    const options = {
        isPublic: (id: string) => ["web", "echo"].includes(id),
        isDatabase: (id: string) => id.startsWith("db"),
    };

    it("puts public Apps first, then private Apps, then databases, each near the Apps that call it", () => {
        const links = [
            { source: "web", target: "api" },
            { source: "echo", target: "worker" },
            { source: "worker", target: "db-cache" },
            { source: "api", target: "db" },
        ];
        expect(trafficLayers(["worker", "db", "api", "echo", "web", "db-cache", "db-lonely"], links, options)).toEqual([
            ["echo", "web"],
            ["worker", "api"],
            ["db-cache", "db", "db-lonely"],
        ]);
    });

    it("keeps an App without callers in its own order, survives a cycle, and drops empty layers", () => {
        const links = [
            { source: "x", target: "y" },
            { source: "y", target: "x" },
            { source: "outside", target: "y" },
        ];
        expect(trafficLayers(["y", "x"], links, options)).toEqual([["y", "x"]]);
        expect(trafficLayers([], [], options)).toEqual([]);
        expect(trafficLayers(["db"], [], options)).toEqual([["db"]]);
    });
});

describe("routes", () => {
    it("reads a node's card part under its label and above its Volumes, measured or not", () => {
        expect(routeNode({ id: "db", position: { x: 10, y: 20 }, measured: { width: 252, height: 190 } }, 1)).toEqual({
            id: "db",
            l: 10,
            r: 262,
            t: 20,
            b: 210,
            out: 262,
            h: 190 - 24 - ATTACHED_SPACE,
            mid: 20 + 24 + (190 - 24 - ATTACHED_SPACE) / 2,
        });
        expect(routeNode({ id: "web", position: { x: 0, y: 0 } })).toMatchObject({
            r: NODE_WIDTH,
            b: NODE_HEIGHT,
            h: NODE_HEIGHT - 24,
        });
    });

    it("sends a line from each Internet row and one for every call between Apps", () => {
        const links = [{ source: "web", target: "api" }];
        expect(routeLinks({ y: 100 }, [{ appId: "web", row: 1 }], links)).toEqual([
            {
                id: "INTERNET-web-1",
                source: "INTERNET",
                target: "web",
                pub: true,
                rowY: 100 + 24 + 6 + INTERNET_ROW + 16,
            },
            { id: "internal-web-api", source: "web", target: "api", pub: false },
        ]);
        expect(routeLinks(undefined, [{ appId: "web", row: 0 }], links)).toHaveLength(1);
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

describe("canvasFit", () => {
    it("keeps the Apps beside the panel and above the zoom bar and dock, and close to a phone's edges", () => {
        expect(canvasFit(0, false).room).toEqual({ top: 72, right: 48, bottom: 88, left: 72 });
        expect(canvasFit(520, false).room.right).toBe(568);
        expect(canvasFit(0, true).room).toEqual({ top: 24, right: 16, bottom: 72, left: 16 });
    });

    it("zooms no further in than 105%, and no further out than readable cards allow on a canvas that wide", () => {
        expect(canvasFit(0, false).maxZoom).toBe(1.05);
        expect(fitFloor(1384, canvasFit(0, false))).toBe(0.75);
        // A 768 window leaves a 712 canvas beside the sidebar; the panel narrows a wide one as much.
        expect(fitFloor(712, canvasFit(0, false))).toBe(0.65);
        expect(fitFloor(1384, canvasFit(640, false))).toBe(0.65);
        expect(fitFloor(390, canvasFit(0, true))).toBe(0.65);
    });
});

describe("fitViewport", () => {
    const canvas = { width: 1000, height: 800 };
    const fit = canvasFit(0, false);

    it("centres Apps that fit in the room the fit leaves, at no more than 105%", () => {
        const viewport = fitViewport({ x: 0, y: 0, width: 400, height: 300 }, canvas, fit);
        expect(viewport.zoom).toBe(1.05);
        expect(viewport.x).toBeCloseTo(500 - 210);
        expect(viewport.y).toBeCloseTo(400 - 157.5);
    });

    it("starts a Project too big at the floor zoom at the Internet, at the top left, rather than cut on both sides", () => {
        const viewport = fitViewport({ x: -100, y: -50, width: 2000, height: 1200 }, canvas, fit);
        expect(viewport).toEqual({ x: 24 + 75, y: 72 + 37.5, zoom: 0.75 });
    });

    it("centres the side that still fits", () => {
        const viewport = fitViewport({ x: 0, y: 0, width: 2000, height: 400 }, canvas, fit);
        expect(viewport.zoom).toBe(0.75);
        expect(viewport.x).toBe(24);
        expect(viewport.y).toBeCloseTo(400 - 150);
    });
});

describe("keepMeasured", () => {
    it("gives each rebuilt node the size measured for it, so React Flow never hides it to measure again", () => {
        const current = [
            { id: "web", position: { x: 0, y: 0 }, measured: { width: 252, height: 126 } },
            { id: "gone", position: { x: 0, y: 0 }, measured: { width: 252, height: 126 } },
        ];
        const next = [
            { id: "web", position: { x: 10, y: 0 } },
            { id: "new", position: { x: 300, y: 0 } },
            { id: "sized", position: { x: 600, y: 0 }, measured: { width: 300, height: 100 } },
        ];
        expect(keepMeasured(next, current)).toEqual([
            { id: "web", position: { x: 10, y: 0 }, measured: { width: 252, height: 126 } },
            { id: "new", position: { x: 300, y: 0 } },
            { id: "sized", position: { x: 600, y: 0 }, measured: { width: 300, height: 100 } },
        ]);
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

describe("layoutBlock", () => {
    const options = {
        sizeOf: () => ({ width: NODE_WIDTH, height: 100 }),
        isPublic: () => false,
        isDatabase: (id: string) => id === "db",
        gap: { column: 150, row: 44 },
    };

    it("wraps a long column into a grid that fits the canvas, and centres a short one beside it", () => {
        const ids = Array.from({ length: 12 }, (_, index) => `app-${index}`);
        const { positions, width, height } = layoutBlock(
            [...ids, "db"],
            ids.map((id) => ({ source: id, target: "db" })),
            { x: 0, y: 0 },
            options,
        );
        const columns = new Set(ids.map((id) => positions.get(id)?.x));
        const rows = new Set(ids.map((id) => positions.get(id)?.y));
        expect(columns.size).toBeGreaterThan(1);
        expect(rows.size * columns.size).toBeGreaterThanOrEqual(12);
        expect([...columns].sort((a = 0, b = 0) => a - b)[1]).toBe(NODE_WIDTH + 64);
        const db = positions.get("db");
        expect(db?.x).toBe(width - NODE_WIDTH);
        expect(db?.y).toBe((height + 44 - 144) / 2);
    });

    it("lays out nothing for no Apps", () => {
        expect(layoutBlock([], [], { x: 0, y: 0 }, options)).toEqual({ positions: new Map(), width: 0, height: 0 });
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
        const route = (id: string) => [id, { id, d: "M0 0", head: "M0 0" }] as const;
        const routes = new Map([route("INTERNET-web-0"), route("INTERNET-api-1"), route("internal-web-api")]);
        const lines = [
            { appId: "web", row: 0 },
            { appId: "api", row: 1 },
            { appId: "api", row: 1 },
        ];
        const names = new Map(["web", "api", "db", "worker"].map((id) => [id, `my-${id}`]));
        const edges = trafficEdges(lines, links, "api", routes, names);
        expect(edges.map(({ ariaLabel }) => ariaLabel).slice(1, 3)).toEqual([
            "Traffic from the Internet to my-api",
            "Traffic from my-web to my-api",
        ]);
        expect(edges.map(({ id, data, className }) => [id, data?.route?.id, className])).toEqual([
            ["INTERNET-web-0", "INTERNET-web-0", "fastploy-edge-public fastploy-edge-dimmed"],
            ["INTERNET-api-1", "INTERNET-api-1", "fastploy-edge-public fastploy-edge-focused"],
            ["internal-web-api", "internal-web-api", "fastploy-edge-private fastploy-edge-focused"],
            ["internal-api-db", undefined, "fastploy-edge-private fastploy-edge-focused"],
            ["internal-worker-db", undefined, "fastploy-edge-private fastploy-edge-dimmed"],
        ]);
        // A line from a row waits for its route; the rows' routes come with the Internet card's position.
        expect(trafficEdges([{ appId: "web", row: 0 }], [], undefined, new Map(), names)).toEqual([]);
    });
});

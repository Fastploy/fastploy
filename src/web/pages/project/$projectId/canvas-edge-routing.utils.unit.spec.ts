import {
    cachedRouteEdges,
    edgePath,
    type RouteLink,
    type RouteNode,
    routeEdges,
    scoreBudget,
    searchOrders,
} from "./canvas-edge-routing.utils";

const node = (id: string, x: number, y: number, h = 98): RouteNode => ({
    id,
    l: x,
    r: x + 252,
    t: y,
    b: y + h + 24,
    out: x + 252,
    h,
    mid: y + 24 + h / 2,
});

/** The numbers of a path, in pairs: every point it passes and every corner's control point. */
const points = (d: string) => {
    const numbers = d.match(/-?\d+(\.\d+)?/g)?.map(Number) ?? [];
    return numbers.flatMap((value, index) => (index % 2 ? [] : [[value, numbers[index + 1]]]));
};

describe("edgePath", () => {
    it("draws a straight run as one line and rounds each corner", () => {
        expect(
            edgePath([
                [0, 0],
                [100, 0],
            ]),
        ).toBe("M0 0 L100 0");
        expect(
            edgePath([
                [0, 0],
                [50, 0],
                [50, 80],
                [100, 80],
            ]),
        ).toBe("M0 0 L40 0 Q50 0, 50 10 L50 70 Q50 80, 60 80 L100 80");
    });
});

describe("routeEdges", () => {
    const nodes = [node("INTERNET", 0, 100, 120), node("web", 420, 0), node("api", 420, 300), node("db", 820, 150)];
    const links: RouteLink[] = [
        { id: "INTERNET-web-0", source: "INTERNET", target: "web", pub: true, rowY: 146 },
        { id: "internal-web-api", source: "web", target: "api", pub: false },
        { id: "internal-api-db", source: "api", target: "db", pub: false },
        { id: "internal-web-db", source: "web", target: "db", pub: false },
    ];
    const routes = new Map(routeEdges(nodes, links).map((route) => [route.id, route]));

    const cardOf = (id: string) => nodes.find((card) => card.id === id);

    it("routes every line, in the order it was given", () => {
        expect([...routes.keys()]).toEqual(links.map(({ id }) => id));
    });

    it.each(links)("draws $id from its source's right edge to an arrowhead at its target's left edge", (link) => {
        const route = routes.get(link.id) ?? { d: "", head: "" };
        const target = cardOf(link.target) ?? node("missing", 0, 0);
        const path = points(route.d);
        expect(path[0][0]).toBe(cardOf(link.source)?.out);
        expect(path.at(-1)?.[0]).toBe(target.l - 7);
        expect(points(route.head)[1][0]).toBe(target.l);
    });

    it("starts an Internet line level with its domain row", () => {
        expect(points(routes.get("INTERNET-web-0")?.d ?? "")[0]).toEqual([252, 146]);
    });

    it("takes a call within one column round through the gutter, never across the cards", () => {
        const path = points(routes.get("internal-web-api")?.d ?? "");
        expect(Math.min(...path.map(([x]) => x))).toBeLessThan(420);
        expect(path.at(-1)?.[1]).toBe(nodes[2].mid);
    });

    it("spaces the lines that leave or reach one card apart", () => {
        const leaving = ["internal-web-api", "internal-web-db"].map((id) => points(routes.get(id)?.d ?? "")[0][1]);
        const reaching = ["internal-api-db", "internal-web-db"].map(
            (id) => points(routes.get(id)?.d ?? "").at(-1)?.[1],
        );
        expect(Math.abs(leaving[0] - leaving[1])).toBe(14);
        expect(Math.abs((reaching[0] ?? 0) - (reaching[1] ?? 0))).toBe(14);
    });

    it("draws nothing without nodes or lines, and the same routes when asked quickly", () => {
        expect(routeEdges([], links)).toEqual([]);
        expect(routeEdges(nodes, [])).toEqual([]);
        expect(routeEdges(nodes, links, true)).toHaveLength(links.length);
    });
});

/** A grown Project: `count` cards in five columns and `extra` calls between them, seeded, behind six domains. */
function denseGraph(count: number, extra: number) {
    const nodes = [node("INTERNET", 0, 100, 220)];
    for (let i = 0; i < count; i++) nodes.push(node(`app-${i}`, 420 + (i % 5) * 400, Math.floor(i / 5) * 170));
    const links: RouteLink[] = Array.from({ length: 6 }, (_, row) => ({
        id: `INTERNET-app-${row * 5}-${row}`,
        source: "INTERNET",
        target: `app-${row * 5}`,
        pub: true,
        rowY: 146 + row * 30,
    }));
    let seed = 3;
    const next = () => {
        seed = (seed * 1664525 + 1013904223) >>> 0;
        return Math.floor((seed / 4294967296) * count);
    };
    while (links.length < extra + 6) {
        const [source, target] = [next(), next()];
        if (source !== target)
            links.push({ id: `link-${links.length}`, source: `app-${source}`, target: `app-${target}`, pub: false });
    }
    return { nodes, links };
}

describe("searchOrders", () => {
    /** Orders as a grown Project has them: a port, lane or track order for every card side, gutter and band. */
    const orders = () => Array.from({ length: 40 }, (_, o) => Array.from({ length: 10 }, (_, i) => o * 10 + i));

    it.each([12, 40, 86, 200])("scores the orders of %i lines no more than its budget allows", (runCount) => {
        const order = orders();
        let calls = 0;
        // Never good enough to stop early, as on a dense graph, so only the budget ends the search.
        const score = () => {
            calls++;
            return 2 + Math.abs(Math.sin(calls * 7.3 + order[0][0]));
        };
        searchOrders(order, score, runCount);
        expect(calls).toBeGreaterThan(0);
        expect(calls).toBeLessThanOrEqual(scoreBudget(runCount));
        expect(order.flat().toSorted((a, b) => a - b)).toEqual(orders().flat());
    });

    it("gives a Project with more lines fewer scores, each of which costs more", () => {
        expect(scoreBudget(86)).toBeLessThan(scoreBudget(40));
        expect(scoreBudget(400)).toBeGreaterThan(0);
    });
});

describe("cachedRouteEdges", () => {
    const { nodes, links } = denseGraph(40, 80);
    const full = new Map(routeEdges(nodes, links).map((route) => [route.id, route]));

    it("routes a grown Project quickly while a card is dragged, without the full search", () => {
        const quick = new Map(routeEdges(nodes, links, true).map((route) => [route.id, route]));
        expect([...quick.keys()]).toEqual([...full.keys()]);
        expect(quick).not.toEqual(full);
    });

    it("finds the routes again only when the cards, the lines or the drag changed", () => {
        const cache = { key: "", routes: new Map() };
        const first = cachedRouteEdges(cache, nodes, links, false);
        expect(cachedRouteEdges(cache, nodes, links, false)).toBe(first);
        expect(first).toEqual(full);
    });

    it("draws a layout the same once the drag stops as after a reload", () => {
        const cache = { key: "", routes: new Map() };
        cachedRouteEdges(cache, nodes, links, true);
        expect(cachedRouteEdges(cache, nodes, links, false)).toEqual(full);
    });
});

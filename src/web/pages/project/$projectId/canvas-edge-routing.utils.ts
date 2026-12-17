/**
 * The design's traffic lines (the mockup's canvas.js `routeEdges`): from a card's or a domain row's right side to a
 * card's left side, as rounded orthogonal runs. Every line has its own port on each card, its own lane in the gutter
 * between two columns and, when what it calls is not in the next column, its own track in a free band between rows,
 * so it never runs under a card and each can be followed by eye. Ports, lanes and tracks are then ordered so the lines
 * cross as little as they can.
 */

/** A card as the routes see it: its whole box (label and Volumes included) and where its card part sits. */
export type RouteNode = {
    id: string;
    /** Left, right, top and bottom of the whole node. */
    l: number;
    r: number;
    t: number;
    b: number;
    /** The card's right edge, where lines leave. */
    out: number;
    /** The card's height and vertical centre, where lines arrive. */
    h: number;
    mid: number;
};

export type RouteLink = { id: string; source: string; target: string; pub: boolean; row?: number; rowY?: number };
export type Route = { id: string; d: string; head: string };

const EDGE = { r: 10, port: 14, lane: 16, track: 12, head: 7 } as const;

type Column = { l: number; r: number };
type Slot = { e: Run; key: "x1" | "x2"; span: () => number[] };
type Gutter = { i: number; lo: number; hi: number; order: Slot[] };
type Band = { x0: number; x1: number; lo: number; hi: number; order: Run[] };
type Run = {
    id: string;
    s: RouteNode;
    t: RouteNode;
    pub: boolean;
    fixed: number | null;
    sy: number;
    ty: number;
    v: Gutter[];
    g?: Band;
    hx: number[];
    x1: number;
    x2: number;
    yc: number;
    head: number;
    pts: number[][];
};
type Side = { n: RouteNode; key: "sy" | "ty"; order: Run[] };

function columnsOf(nodes: RouteNode[]) {
    const cols: Column[] = [];
    for (const n of [...nodes].sort((a, b) => a.l - b.l)) {
        const last = cols.at(-1);
        if (last && n.l < last.r + 32) last.r = Math.max(last.r, n.r);
        else cols.push({ l: n.l, r: n.r });
    }
    return cols;
}

function guttersOf(cols: Column[]): Gutter[] {
    const gutters = cols.map((c, i) => ({ i, lo: i ? cols[i - 1].r : c.l - 96, hi: c.l, order: [] as Slot[] }));
    const last = cols[cols.length - 1];
    gutters.push({ i: cols.length, lo: last.r, hi: last.r + 96, order: [] });
    return gutters;
}

/** One run per link; domains folded into one row of the Internet share one line per App. */
function runsOf(links: RouteLink[], byId: Map<string, RouteNode>) {
    const runs: Run[] = [];
    const seen = new Set<string>();
    for (const link of links) {
        const s = byId.get(link.source);
        const t = byId.get(link.target);
        const fixed = link.rowY ?? null;
        const key = `${link.source}@${fixed}>${link.target}`;
        if (!s || !t || seen.has(key)) continue;
        seen.add(key);
        runs.push({
            ...{ id: link.id, s, t, pub: link.pub, fixed, sy: fixed ?? s.mid, ty: t.mid },
            ...{ v: [], hx: [], x1: 0, x2: 0, yc: 0, head: 4, pts: [] },
        });
    }
    return runs;
}

type Layout = { nodes: RouteNode[]; gut: Gutter[]; colOf: (n: RouteNode) => number; top: number; bottom: number };

const clearRun = (nodes: RouteNode[], y: number, x0: number, x1: number) =>
    !nodes.some((n) => n.r > x0 && n.l < x1 && y > n.t - 16 && y < n.b + 16);

/** The free bands between the rows of cards that stand between two gutters. */
function freeBands(layout: Layout, x0: number, x1: number) {
    const walls = layout.nodes
        .filter((n) => n.r > x0 && n.l < x1)
        .map((n) => [n.t - 8, n.b + 8])
        .sort((p, q) => p[0] - q[0]);
    const free: number[][] = [];
    let y = layout.top;
    for (const [p, q] of walls) {
        if (p - y >= 12) free.push([y, p]);
        y = Math.max(y, q);
    }
    if (layout.bottom - y >= 12) free.push([y, layout.bottom]);
    return free;
}

/** The band a run that crosses columns takes: the nearest free one, then the least busy. */
function chooseBand(e: Run, layout: Layout, bands: Band[], x0: number, x1: number) {
    let best: { lo: number; hi: number; cost: number } | undefined;
    for (const [freeLo, freeHi] of freeBands(layout, x0, x1)) {
        const at = Math.min(freeHi - 6, Math.max(freeLo + 6, (e.sy + e.ty) / 2));
        const lo = Math.max(freeLo, at - 36);
        const hi = Math.min(freeHi, at + 36);
        const busy = bands
            .filter((g) => g.x0 < x1 && x0 < g.x1 && g.lo < hi && lo < g.hi)
            .reduce((sum, g) => sum + g.order.length, 0);
        const cost = Math.abs(e.sy - at) + Math.abs(e.ty - at) + busy * 10;
        if (!best || cost < best.cost) best = { lo, hi, cost };
    }
    return best ?? { lo: layout.bottom - 12, hi: layout.bottom, cost: 0 };
}

function shapeRun(e: Run, layout: Layout, bands: Band[]) {
    const gs = layout.gut[layout.colOf(e.s) + 1];
    const gt = layout.gut[layout.colOf(e.t)];
    if (gs === gt) e.v = [gs];
    else if (gs.i < gt.i && clearRun(layout.nodes, e.sy, gs.lo, gt.lo)) e.v = [gt];
    else if (gs.i < gt.i && clearRun(layout.nodes, e.ty, gs.hi, gt.hi)) e.v = [gs];
    else {
        const x0 = Math.min(gs.lo, gt.lo);
        const x1 = Math.max(gs.hi, gt.hi);
        const best = chooseBand(e, layout, bands, x0, x1);
        let g = bands.find((b) => b.x0 <= x1 && x0 <= b.x1 && Math.min(b.hi, best.hi) - Math.max(b.lo, best.lo) >= 12);
        if (!g) {
            g = { x0, x1, lo: best.lo, hi: best.hi, order: [] };
            bands.push(g);
        }
        g.x0 = Math.min(g.x0, x0);
        g.x1 = Math.max(g.x1, x1);
        g.lo = Math.max(g.lo, best.lo);
        g.hi = Math.min(g.hi, best.hi);
        g.order.push(e);
        e.v = [gs, gt];
        e.g = g;
        e.hx = [x0, x1];
    }
}

/** The lines on one side of a card, top to bottom in the order of where they go or come from. */
function sidesOf(nodes: RouteNode[], runs: Run[]): Side[] {
    const toward = (e: Run, y: number) => (e.g ? (e.g.lo + e.g.hi) / 2 : y);
    return nodes.flatMap((n) => {
        const outs = runs
            .filter((e) => e.s === n && e.fixed === null)
            .sort((a, b) => toward(a, a.t.mid) - toward(b, b.t.mid) || a.t.mid - b.t.mid);
        const ins = runs.filter((e) => e.t === n).sort((a, b) => toward(a, a.sy) - toward(b, b.sy) || a.sy - b.sy);
        return [
            ...(outs.length ? [{ n, key: "sy" as const, order: outs }] : []),
            ...(ins.length ? [{ n, key: "ty" as const, order: ins }] : []),
        ];
    });
}

/** Runs that overlap along their length take separate lanes, in the order given; the rest may share one. */
function place<T>(
    order: T[],
    span: (item: T) => number[],
    lo: number,
    hi: number,
    gap: number,
    set: (item: T, at: number) => void,
) {
    const spans = order.map((item) => span(item).sort((p, q) => p - q));
    const level: number[] = [];
    for (const [i, [a, b]] of spans.entries()) {
        level[i] = 0;
        for (let j = 0; j < i; j++)
            if (a < spans[j][1] + 10 && spans[j][0] < b + 10) level[i] = Math.max(level[i], level[j] + 1);
    }
    const n = Math.max(0, ...level) + 1;
    const step = n > 1 ? Math.min(gap, Math.max(0, hi - lo) / (n - 1)) : 0;
    for (const [i, item] of order.entries()) set(item, (lo + hi) / 2 + (level[i] - (n - 1) / 2) * step);
}

function build(sides: Side[], bands: Band[], gut: Gutter[], runs: Run[]) {
    for (const { n, key, order } of sides) {
        const step = Math.min(EDGE.port, (n.h - 36) / Math.max(1, order.length - 1));
        for (const [i, e] of order.entries()) {
            e[key] = n.mid + (i - (order.length - 1) / 2) * step;
            if (key === "ty") e.head = order.length > 1 ? Math.max(2.5, Math.min(4, step / 2 - 0.75)) : 4;
        }
    }
    for (const g of bands)
        place(
            g.order,
            (e) => [...e.hx],
            g.lo + 4,
            g.hi - 4,
            EDGE.track,
            (e, y) => (e.yc = y),
        );
    for (const g of gut)
        place(
            g.order,
            (slot) => slot.span(),
            g.lo + 14,
            g.hi - 20,
            EDGE.lane,
            (slot, x) => (slot.e[slot.key] = x),
        );
    for (const e of runs)
        e.pts = e.g
            ? [
                  [e.s.out, e.sy],
                  [e.x1, e.sy],
                  [e.x1, e.yc],
                  [e.x2, e.yc],
                  [e.x2, e.ty],
                  [e.t.l, e.ty],
              ]
            : [
                  [e.s.out, e.sy],
                  [e.x1, e.sy],
                  [e.x1, e.ty],
                  [e.t.l, e.ty],
              ];
}

type Segment = [run: number, at: number, from: number, to: number];

function segmentsOf(runs: Run[]) {
    const flat: Segment[] = [];
    const upright: Segment[] = [];
    let length = 0;
    for (const [i, e] of runs.entries())
        for (let k = 1; k < e.pts.length; k++) {
            const [px, py] = e.pts[k];
            const [ox, oy] = e.pts[k - 1];
            if (py === oy) flat.push([i, py, Math.min(px, ox), Math.max(px, ox)]);
            else upright.push([i, px, Math.min(py, oy), Math.max(py, oy)]);
            length += Math.abs(px - ox) + Math.abs(py - oy);
        }
    return { flat, upright, length };
}

/** Two runs of different lines on top of each other along the same axis. */
function overlaps(segments: Segment[]) {
    let count = 0;
    const sorted = [...segments].sort((a, b) => a[1] - b[1]);
    for (const [i, a] of sorted.entries())
        for (let j = i + 1; j < sorted.length && sorted[j][1] - a[1] < 4; j++) {
            const b = sorted[j];
            if (a[0] !== b[0] && a[2] < b[3] - 1 && b[2] < a[3] - 1) count++;
        }
    return count;
}

/** Crossings count 1, two lines on top of each other count 4, and wire length breaks ties. */
function cost(sides: Side[], bands: Band[], gut: Gutter[], runs: Run[]) {
    build(sides, bands, gut, runs);
    const { flat, upright, length } = segmentsOf(runs);
    let crossings = 0;
    for (const h of flat)
        for (const v of upright)
            if (h[0] !== v[0] && v[1] > h[2] && v[1] < h[3] && h[1] > v[2] && h[1] < v[3]) crossings++;
    return crossings + (overlaps(flat) + overlaps(upright)) * 4 + length / 1e5;
}

/**
 * Tries each item of one order at each nearby place, keeping a move that lowers the cost below `best`; returns the
 * cost it ends at.
 */
function improveOrder(o: unknown[], score: () => number, best: number) {
    // A long row of lanes only tries the places near each one, to stay quick on a grown Project.
    const reach = o.length > 8 ? 3 : o.length;
    let least = best;
    for (let i = 0; i < o.length; i++)
        for (let j = Math.max(0, i - reach); j < Math.min(o.length, i + reach + 1); j++) {
            if (i === j) continue;
            const [item] = o.splice(i, 1);
            o.splice(j, 0, item);
            const c = score();
            if (c < least - 1e-9) {
                least = c;
                continue;
            }
            o.splice(j, 1);
            o.splice(i, 0, item);
        }
    return least;
}

/** Moves one port, lane or track at a time to wherever it lowers the cost, until nothing improves. */
function settle(orders: unknown[][], score: () => number, passes: number) {
    let best = score();
    for (let pass = 0, better = true; better && pass < passes; pass++) {
        const start = best;
        for (const o of orders) best = improveOrder(o, score, best);
        better = best < start;
    }
    return best;
}

/**
 * The work one routing may spend, in pairs of segments compared: a score compares each flat run with each upright
 * one, so it grows with the square of the lines. 1.5 million keeps a first paint near 50 ms on a 40-App Project.
 */
const SCORE_WORK = 1_500_000;

/** How many scores one routing may spend: fewer on a graph with more lines, since each costs more there. */
export function scoreBudget(runCount: number) {
    return Math.max(40, Math.floor(SCORE_WORK / runCount ** 2));
}

/**
 * The natural order first, then, on a small graph, a few shuffled starts, seeded so a Project always draws the same
 * way: the first search can stop at a poor arrangement. It stops once it spent `scoreBudget`, keeping the best yet.
 */
export function searchOrders(orders: unknown[][], score: () => number, runCount: number) {
    const passes = runCount > 16 ? 3 : 6;
    let left = scoreBudget(runCount);
    const budgeted = () => (left-- > 0 ? score() : Number.POSITIVE_INFINITY);
    let least = settle(orders, budgeted, passes);
    let kept = orders.map((o) => [...o]);
    let seed = 7;
    const random = () => {
        seed = (seed * 1664525 + 1013904223) >>> 0;
        return seed / 4294967296;
    };
    for (let k = runCount > 16 ? 0 : 16; k > 0 && least >= 1 && left > 0; k--) {
        for (const o of orders)
            for (let i = o.length - 1; i > 0; i--) {
                const j = Math.floor(random() * (i + 1));
                [o[i], o[j]] = [o[j], o[i]];
            }
        const c = settle(orders, budgeted, passes);
        if (c < least - 1e-9) {
            least = c;
            kept = orders.map((o) => [...o]);
        }
    }
    for (const [i, o] of orders.entries()) o.splice(0, o.length, ...kept[i]);
}

const round = (value: number) => Math.round(value * 10) / 10;

/** A short step between two runs that keep going the same way is one soft S, not two tight corners. */
function softStep(a: number[], b: number[], c: number[], n: number[] | undefined, l1: number, l2: number) {
    if (!n || b[0] !== c[0] || l2 >= 12 || (b[0] - a[0]) * (n[0] - c[0]) <= 0) return undefined;
    const dir = Math.sign(b[0] - a[0]);
    const w = Math.min(Math.max(l2 * 1.5, 14), l1 / 2, Math.abs(n[0] - c[0]) / 2);
    return ` L${round(b[0] - dir * w)} ${round(b[1])} C${round(b[0])} ${round(b[1])}, ${round(c[0])} ${round(c[1])}, ${round(c[0] + dir * w)} ${round(c[1])}`;
}

/** An orthogonal run through the points, its corners rounded. */
export function edgePath(points: number[][]) {
    const p = points.filter(
        (a, i) => !i || Math.abs(a[0] - points[i - 1][0]) + Math.abs(a[1] - points[i - 1][1]) > 0.5,
    );
    let d = `M${round(p[0][0])} ${round(p[0][1])}`;
    for (let i = 1; i < p.length - 1; i++) {
        const [a, b, c, n] = [p[i - 1], p[i], p[i + 1], p[i + 2]];
        const l1 = Math.abs(b[0] - a[0]) + Math.abs(b[1] - a[1]);
        const l2 = Math.abs(c[0] - b[0]) + Math.abs(c[1] - b[1]);
        const soft = softStep(a, b, c, n, l1, l2);
        if (soft) {
            d += soft;
            i++;
            continue;
        }
        const r = Math.min(EDGE.r, l1 / 2, l2 / 2);
        d += ` L${round(b[0] - Math.sign(b[0] - a[0]) * r)} ${round(b[1] - Math.sign(b[1] - a[1]) * r)} Q${round(b[0])} ${round(b[1])}, ${round(b[0] + Math.sign(c[0] - b[0]) * r)} ${round(b[1] + Math.sign(c[1] - b[1]) * r)}`;
    }
    const z = p[p.length - 1];
    return `${d} L${round(z[0])} ${round(z[1])}`;
}

/**
 * Every line's path and its arrowhead. `quick` keeps the natural order of ports, lanes and tracks without searching
 * for a better one, for redrawing on every frame while a card is dragged: about a millisecond on a 40-App Project.
 */
export function routeEdges(nodes: RouteNode[], links: RouteLink[], quick = false): Route[] {
    if (nodes.length === 0 || links.length === 0) return [];
    const byId = new Map(nodes.map((n) => [n.id, n]));
    const cols = columnsOf(nodes);
    const layout: Layout = {
        nodes,
        gut: guttersOf(cols),
        colOf: (n) =>
            Math.max(
                0,
                cols.findIndex((c) => n.l >= c.l && n.r <= c.r),
            ),
        top: Math.min(...nodes.map((n) => n.t)) - 72,
        bottom: Math.max(...nodes.map((n) => n.b)) + 72,
    };
    const runs = runsOf(links, byId);
    const bands: Band[] = [];
    for (const e of runs) shapeRun(e, layout, bands);
    for (const e of runs) {
        if (e.g) {
            e.v[0].order.push({ e, key: "x1", span: () => [e.sy, e.yc] });
            e.v[1].order.push({ e, key: "x2", span: () => [e.yc, e.ty] });
        } else e.v[0].order.push({ e, key: "x1", span: () => [e.sy, e.ty] });
    }
    const sides = sidesOf(nodes, runs);
    const orders: unknown[][] = [...sides, ...bands, ...layout.gut].map((x) => x.order).filter((o) => o.length > 1);
    if (!quick) searchOrders(orders, () => cost(sides, bands, layout.gut, runs), runs.length);
    build(sides, bands, layout.gut, runs);
    return runs.map((e) => {
        const x = e.t.l;
        const y = round(e.ty);
        const d = edgePath([...e.pts.slice(0, -1), [x - EDGE.head, e.ty]]);
        const head = `M${x - EDGE.head} ${y - e.head} L${x} ${y} L${x - EDGE.head} ${y + e.head}Z`;
        return { id: e.id, d, head };
    });
}

export type RouteCache = { key: string; routes: Map<string, Route> };

/**
 * The routes depend on where the cards are and how big, not on the view or the selection: they are found again only
 * when a card moved, changed size or stopped being dragged, so a layout draws the same after a drag as after a reload.
 */
export function cachedRouteEdges(cache: RouteCache, nodes: RouteNode[], links: RouteLink[], dragging: boolean) {
    const key = JSON.stringify([nodes, links, dragging]);
    if (key !== cache.key) {
        cache.routes = new Map(routeEdges(nodes, links, dragging).map((route) => [route.id, route]));
        cache.key = key;
    }
    return cache.routes;
}

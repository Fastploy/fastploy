import { minimapLayout } from "./project-minimap.utils";

const app = (id: string, more: Partial<Parameters<typeof minimapLayout>[0][number]> = {}) => ({
    id,
    cell: "running" as const,
    public: false,
    database: false,
    ...more,
});

it("draws nothing for an Environment without Apps", () => {
    expect(minimapLayout([], [])).toBeUndefined();
});

it("lays the Apps out in the canvas's traffic columns, databases last, with the Internet card before the public ones", () => {
    const map = minimapLayout(
        [app("db", { database: true }), app("web", { public: true }), app("api", { cell: "attn" })],
        [
            { source: "web", target: "api" },
            { source: "api", target: "db" },
            // A line to an App the preview does not draw, or to itself, is left out.
            { source: "api", target: "elsewhere" },
            { source: "web", target: "web" },
        ],
    );
    if (!map) throw new Error("Expected a map");
    const x = Object.fromEntries(map.nodes.map((node) => [node.id, node.x]));
    expect(x.web).toBeLessThan(x.api);
    expect(x.api).toBeLessThan(x.db);
    expect(map.internet).toMatchObject({ rows: ["web"] });
    expect(map.internet?.x).toBeLessThan(x.web);
    expect(map.edges.map(({ key, public: reached }) => [key, reached])).toEqual([
        ["internet:web", true],
        ["web:api", false],
        ["api:db", false],
    ]);
    expect(map.edges.every(({ path }) => path.startsWith("M"))).toBe(true);
    expect(map.nodes.find(({ id }) => id === "api")?.cell).toBe("attn");
});

it("frames everything it draws with room to spare, and draws a lone App no larger than a canvas of a few", () => {
    const lone = minimapLayout([app("web")], []);
    expect(lone?.internet).toBeUndefined();
    // 352 by 250 with its room, centred in the least the preview shows.
    expect(lone?.viewBox).toBe("-374 -165 1000 480");
    const wide = minimapLayout(
        ["a", "b", "c", "d"].map((id) => app(id)),
        [
            { source: "a", target: "b" },
            { source: "b", target: "c" },
            { source: "c", target: "d" },
        ],
    );
    // The canvas lays Apps of one kind out together, so the four fit the least the preview shows, framed with room.
    const [x, y, width, height] = wide?.viewBox.split(" ").map(Number) ?? [];
    expect([width, height]).toEqual([1000, 480]);
    for (const node of wide?.nodes ?? []) {
        expect(node.x).toBeGreaterThan(x);
        expect(node.y).toBeGreaterThan(y);
        expect(node.x + node.width).toBeLessThan(x + width);
        expect(node.y + node.height).toBeLessThan(y + height);
    }
});

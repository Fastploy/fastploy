import { drawnServers, lineRows, networkRows, snappedTimes } from "./monitoring-lines.utils";
import { testPoint, testServer } from "./monitoring-test.fixture";
import type { ServerLine } from "./use-server-lines";

const line = (name: string, points?: ServerLine["points"]): ServerLine => ({ key: `compute-1:${name}`, name, points });

describe("snappedTimes", () => {
    it("keeps each point on its own step when the Compute's clock jitters across a step's edge", () => {
        // Live points ten seconds apart, each a little early or late around the 5 s edge between two steps.
        const times = [60_000, 74_900, 85_100, 94_800, 105_300, 114_950];
        expect(snappedTimes(times, 10_000, 60_000)).toEqual([60_000, 70_000, 80_000, 90_000, 100_000, 110_000]);
    });

    it("builds up no error over a long run of slightly long intervals", () => {
        const times = Array.from({ length: 60 }, (_, index) => 60_000 + index * 10_400);
        const placed = snappedTimes(times, 10_000, 60_000);
        expect(Math.abs(placed.at(-1)! - times.at(-1)!)).toBeLessThanOrEqual(5_000);
        expect(new Set(placed).size).toBe(times.length);
    });
});

describe("lineRows", () => {
    it("joins points from Servers sampled on their own clocks into the row of their step", () => {
        const { rows } = lineRows(
            [line("a", [testPoint(60_000), testPoint(120_000)]), line("b", [testPoint(61_500, { cpuCores: 4 })])],
            "cpu",
            60_000,
        );
        expect(rows).toEqual([
            { at: 60_000, "compute-1:a": 25, "compute-1:b": 50 },
            { at: 120_000, "compute-1:a": 25 },
        ]);
    });

    it("keeps a jittery live line in one stretch, though another Server's rows lie between its points", () => {
        const a = [60_000, 74_900, 85_100, 94_800].map((at) => testPoint(at));
        const b = [60_000, 65_200, 75_300, 84_700].map((at) => testPoint(at));
        const { rows, stretches } = lineRows([line("a", a), line("b", b)], "cpu", 10_000, 60_000);
        expect(stretches).toEqual(
            new Map([
                ["compute-1:a", 1],
                ["compute-1:b", 1],
            ]),
        );
        expect(rows.filter((row) => "compute-1:a" in row)).toHaveLength(a.length);
        expect(rows.filter((row) => "compute-1:b" in row)).toHaveLength(b.length);
    });

    it("breaks a line only where its Server sent nothing for over 2.5 stored steps", () => {
        const points = [60_000, 120_000, 420_000, 480_000].map((at) => testPoint(at));
        const { rows, stretches } = lineRows([line("a", points)], "cpu", 60_000);
        expect(stretches.get("compute-1:a")).toBe(2);
        expect(rows.map((row) => Object.keys(row).find((key) => key !== "at"))).toEqual([
            "compute-1:a",
            "compute-1:a",
            "compute-1:a~1",
            "compute-1:a~1",
        ]);
    });

    it("draws nothing for a Server whose history has not loaded", () => {
        expect(lineRows([line("a")], "memory", 60_000).rows).toEqual([]);
    });
});

describe("networkRows", () => {
    it("draws the summed traffic out and in", () => {
        expect(networkRows([testPoint(5)])).toEqual([{ at: 5, out: 2 * 1024 ** 2, in: 1024 ** 2 }]);
    });
});

describe("drawnServers", () => {
    const busiest = ["e", "d", "c", "b", "a"].map((name) => testServer(name));
    const names = (drawn: { name: string }[]) => drawn.map(({ name }) => name);

    it("draws the four busiest, in name order so each keeps its colour", () => {
        expect(names(drawnServers(busiest, undefined, 4))).toEqual(["b", "c", "d", "e"]);
    });

    it("draws the picked Servers still in view, else falls back to the busiest", () => {
        expect(names(drawnServers(busiest, ["compute-1:a", "compute-1:gone"], 4))).toEqual(["a"]);
        expect(names(drawnServers(busiest, ["compute-1:gone"], 4))).toEqual(["b", "c", "d", "e"]);
    });
});

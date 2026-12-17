import {
    axisTop,
    type ChartPoint,
    edgeTicks,
    hasValue,
    highestValue,
    lonePoints,
    niceCeiling,
    rangeWindow,
    valueAxisWidth,
    valueTicks,
    withGaps,
} from "./metric-chart.utils";

const MINUTE = 60_000;

it("spans the range up to now, with the spacing of the range's stored rows", () => {
    expect(rangeWindow("1h", 10 * 3_600_000)).toEqual({ domain: [9 * 3_600_000, 10 * 3_600_000], stepMs: MINUTE });
    expect(rangeWindow("30d", 0).stepMs).toBe(6 * 3_600_000);
});

it("breaks the line where points stop for longer than their spacing allows", () => {
    expect(withGaps([{ at: 0 }, { at: MINUTE }, { at: 5 * MINUTE }], MINUTE)).toEqual([
        { at: 0 },
        { at: MINUTE },
        { at: 2 * MINUTE },
        { at: 5 * MINUTE },
    ]);
    expect(withGaps([], MINUTE)).toEqual([]);
});

it("finds the largest value drawn, adding up stacked columns", () => {
    const points = [
        { at: 0, a: 1, b: 2 },
        { at: 1, a: 4, b: null },
    ];
    const series = [{ key: "a" }, { key: "b" }];
    expect(highestValue(points, series, "area")).toBe(4);
    expect(highestValue([{ at: 0, a: 3, b: 2 }], series, "stacked-bar")).toBe(5);
    expect(highestValue([], series, "area")).toBe(0);
});

it("ends an axis at a round number whose half is round too, in the unit bytes show in", () => {
    expect([0.07, 0.55, 2, 2.2, 0.0043, 329, 985].map((value) => niceCeiling(value))).toEqual([
        0.08, 0.6, 2, 3, 0.005, 400, 1000,
    ]);
    expect(niceCeiling(212 * 1024, 1024)).toBe(300 * 1024);
    expect(niceCeiling(900 * 1024, 1024)).toBe(1024 * 1024);
    expect(niceCeiling(1010 * 1024, 1024)).toBe(1024 * 1024);
    expect(niceCeiling(0.5, 1024)).toBe(0.5);
    expect([0, -1, Number.NaN].map((value) => niceCeiling(value))).toEqual([1, 1, 1]);
    expect(valueTicks(500)).toEqual([0, 250, 500]);
});

it("makes the value axis as wide as its longest label", () => {
    expect(valueAxisWidth(["0 B", "300 MB", "600 MB"])).toBe(57);
    expect(valueAxisWidth([])).toBe(12);
});

it("spreads five time ticks evenly over the span, both ends included", () => {
    expect(edgeTicks([1000, 5000])).toEqual([1000, 2000, 3000, 4000, 5000]);
});

describe("axisTop", () => {
    it("ends a share at 100 once the data reaches a fifth of it", () => {
        expect(axisTop(25, { top: 100, floor: 1 })).toBe(100);
        expect(axisTop(97, { top: 100, floor: 1 })).toBe(100);
    });

    it("gives an idle Server's CPU an axis of its own, so its line does not lie on the axis", () => {
        expect(axisTop(0.4, { top: 100, floor: 1 })).toBe(1);
        expect(axisTop(2, { top: 100, floor: 1 })).toBe(3);
        expect(axisTop(0, { top: 100, floor: 1 })).toBe(1);
    });

    it("keeps a limit in view while the data comes near it, and fits quiet data without it", () => {
        expect(axisTop(0.5, { limit: 1 })).toBe(1);
        expect(axisTop(1.2, { limit: 1 })).toBe(2);
        expect(axisTop(0.004, { limit: 1 })).toBe(0.005);
    });

    it("rounds bytes in their unit, from 1 KB", () => {
        expect(axisTop(300 * 1024 ** 2, { limit: 512 * 1024 ** 2, floor: 1024, base: 1024 })).toBe(600 * 1024 ** 2);
        expect(axisTop(0, { floor: 1024, base: 1024 })).toBe(1024);
    });
});

describe("lonePoints", () => {
    const rows: ChartPoint[] = [
        { at: 0, cpu: 1 },
        { at: 1, cpu: 2 },
        { at: 2, cpu: null },
        { at: 3, cpu: 4 },
        { at: 4 },
        { at: 5, cpu: 6 },
    ];

    it("finds the values between gaps that no line reaches", () => {
        expect([...lonePoints(rows, "cpu")]).toEqual([3, 5]);
    });

    it("finds only a series' single value when the chart joins lines across gaps", () => {
        expect([...lonePoints(rows, "cpu", true)]).toEqual([]);
        expect([...lonePoints([{ at: 0 }, { at: 1, cpu: 3 }], "cpu", true)]).toEqual([1]);
    });
});

describe("hasValue", () => {
    const series = [{ key: "cpu" }];

    it("says whether a series has a reading to draw", () => {
        expect(hasValue([{ at: 5, cpu: 0 }], series)).toBe(true);
        expect(hasValue([{ at: 5, cpu: null }, { at: 6 }], series)).toBe(false);
        expect(hasValue([{ at: 5, other: 3 }], series)).toBe(false);
        expect(hasValue([], series)).toBe(false);
    });
});

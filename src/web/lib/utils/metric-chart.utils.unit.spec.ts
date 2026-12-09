import {
    highestValue,
    niceCeiling,
    rangeWindow,
    timeTicks,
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

it("puts time ticks on round times of the zone's clock, away from the edges", () => {
    const end = Date.parse("2026-10-23T10:07:00Z");
    const hour = timeTicks([end - 3_600_000, end], "UTC").map((at) => new Date(at).toISOString().slice(11, 16));
    expect(hour).toEqual(["09:10", "09:20", "09:30", "09:40", "09:50", "10:00"]);
    // Half an hour ahead of UTC, so the zone's whole hours fall at :30 UTC.
    const kolkata = timeTicks([end - 6 * 3_600_000, end], "Asia/Kolkata").map((at) => new Date(at).toISOString());
    expect(kolkata[0]).toBe("2026-10-23T04:30:00.000Z");
    expect(kolkata).toHaveLength(6);
    // Paris leaves summer time on 25 October; ticks stay on its midnights either side.
    const week = timeTicks([Date.parse("2026-10-20T00:00:00Z"), Date.parse("2026-10-30T00:00:00Z")], "Europe/Paris");
    expect(week.map((at) => new Date(at).toISOString())).toEqual([
        "2026-10-21T22:00:00.000Z",
        "2026-10-23T22:00:00.000Z",
        "2026-10-25T23:00:00.000Z",
        "2026-10-27T23:00:00.000Z",
    ]);
});

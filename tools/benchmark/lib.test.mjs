import assert from "node:assert/strict";
import { test } from "vitest";
import { judge, percentile, report } from "./lib.mjs";

test("takes percentiles of unsorted values, and none of no values", () => {
    assert.equal(percentile([9, 1, 5, 3], 0.5), 5);
    assert.equal(percentile([9, 1, 5, 3], 0.9), 9);
    assert.equal(percentile([], 0.5), null);
});

test("meets a goal at or past its target, in the goal's direction, and never with nothing measured", () => {
    const goals = [
        { metric: "minutes", label: "Time", target: 10, unit: "min" },
        { metric: "share", label: "Share", target: 0.9, unit: "share", lowerIsBetter: false },
        { metric: "missing", label: "Missing", target: 1, unit: "min" },
    ];
    const verdicts = judge(goals, { minutes: 10, share: 0.5 });
    assert.deepEqual(
        verdicts.map(({ value, met }) => [value, met]),
        [
            [10, true],
            [0.5, false],
            [null, false],
        ],
    );
    const text = report("Title", verdicts, ["detail"]);
    assert.match(text, /^Title\n\nok {2}\s+Time\s+10 min\s+goal ≤ 10 min$/m);
    assert.match(text, /^MISS\s+Share\s+0\.5 share\s+goal ≥ 0\.9 share$/m);
    assert.match(text, /^MISS\s+Missing\s+none min/m);
    assert.match(text, /\n\ndetail$/);
});

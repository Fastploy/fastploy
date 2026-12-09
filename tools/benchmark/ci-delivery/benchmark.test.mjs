import assert from "node:assert/strict";
import { test } from "vitest";
import { summarize } from "./benchmark.mjs";

const at = (minute) => new Date(Date.UTC(2026, 9, 23, 12, minute)).toISOString();
const job = (name, from, to, conclusion = "success") => ({
    name,
    conclusion,
    startedAt: at(from),
    completedAt: at(to),
});

test("measures CI until green on runs that ran the integration specs, reruns on every green run, and lead time to the next deploy", () => {
    const server = [job("integration", 1, 11), job("e2e", 1, 9), job("unit", 1, 5)];
    const ciRuns = [
        { attempt: 1, createdAt: at(0), updatedAt: at(12), jobs: server },
        // A rerun after a flake: until green counts from the first attempt.
        { attempt: 2, createdAt: at(0), updatedAt: at(30), jobs: server },
        {
            attempt: 1,
            createdAt: at(0),
            updatedAt: at(6),
            jobs: [job("unit", 1, 5), job("integration", 0, 0, "skipped")],
        },
    ];
    const releases = [
        { createdAt: at(13), shippedAt: at(19) },
        { createdAt: at(40), shippedAt: at(47) },
    ];
    const pulls = [
        { createdAt: at(0), mergedAt: at(12) },
        // Not deployed yet: no lead time.
        { createdAt: at(50), mergedAt: at(55) },
    ];

    const { metrics, details } = summarize({ ciRuns, releases, pulls });
    assert.deepEqual(metrics, {
        ciMinutes: 30,
        ciP90Minutes: 30,
        rerunRate: 1 / 3,
        releaseMinutes: 7,
        leadMinutes: 19,
    });
    assert.match(details[0], /3 green CI runs \(2 with integration specs\), 2 releases, 1 pull requests shipped/);
    assert.deepEqual(details.slice(2), ["   10.0 min  integration", "    8.0 min  e2e", "    4.0 min  unit"]);
});

test("reports nothing measured, rather than zero, without samples", () => {
    const { metrics } = summarize({ ciRuns: [], releases: [], pulls: [] });
    assert.deepEqual(Object.values(metrics), [null, null, null, null, null]);
});

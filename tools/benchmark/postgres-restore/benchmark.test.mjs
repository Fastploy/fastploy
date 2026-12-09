import assert from "node:assert/strict";
import { test } from "vitest";
import { metricsOf } from "./benchmark.mjs";

const GiB = 1024 ** 3;

test("scales the restore to 10 GiB of database and measures the recovery point from the last transactions", () => {
    assert.deepEqual(
        metricsOf({
            databaseBytes: 5 * GiB,
            restoreMs: 3 * 60_000,
            sourceLastAt: "2026-12-08T12:00:10.500000Z",
            restoredLastAt: "2026-12-08T12:00:07.000000Z",
            sourceDigest: "100:abc",
            restoredDigest: "100:abc",
        }),
        { restoreMinutesPer10GiB: 6, recoveryPointSeconds: 3.5, restoredRowsMatch: 1 },
    );
});

test("measures nothing it could not, and restored rows that differ miss their goal", () => {
    assert.deepEqual(
        metricsOf({
            databaseBytes: 0,
            restoreMs: 1000,
            sourceLastAt: "",
            restoredLastAt: "2026-12-08T12:00:07Z",
            sourceDigest: "100:abc",
            restoredDigest: "99:abd",
        }),
        { restoreMinutesPer10GiB: null, recoveryPointSeconds: null, restoredRowsMatch: 0 },
    );
});

import assert from "node:assert/strict";
import { test } from "vitest";
import { requireEnvironment } from "./root-env.mjs";

test("required environment reports every missing key", () => {
    assert.throws(() => requireEnvironment({ PRESENT: "yes" }, ["PRESENT", "FIRST", "SECOND"]), /FIRST, SECOND/);
});

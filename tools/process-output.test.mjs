import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { test } from "vitest";
import { captureProcessOutput } from "./process-output.mjs";

test("collects piped output through close, including output larger than the pipe buffer", async () => {
    const child = spawn(
        process.execPath,
        ["-e", 'process.stdout.write("x".repeat(256_000)); process.stderr.write("diagnostic");'],
        { stdio: ["ignore", "pipe", "pipe"] },
    );
    const output = captureProcessOutput(child);
    const [code] = await once(child, "close");
    assert.equal(code, 0);
    assert.equal(output.stdout, "x".repeat(256_000));
    assert.equal(output.stderr, "diagnostic");
});

test("does not require streams when output is inherited or ignored", async () => {
    const child = spawn(process.execPath, ["-e", ""], { stdio: "ignore" });
    const output = captureProcessOutput(child);
    await once(child, "close");
    assert.deepEqual(output, { stdout: "", stderr: "" });
});

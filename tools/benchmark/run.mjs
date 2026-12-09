#!/usr/bin/env node
// Runs a benchmark, compares its measurements with the benchmark's goals, and with --record appends them to its
// results.jsonl. Exits 1 when a goal is missed, so a benchmark can gate a change. See tools/benchmark/README.md.
import { execFileSync } from "node:child_process";
import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { judge, report } from "./lib.mjs";

const root = path.dirname(fileURLToPath(import.meta.url));

/** The named benchmark's module, or the usage and the benchmarks there are. */
async function load(name) {
    const entries = await fs.readdir(root, { withFileTypes: true });
    const available = entries.filter((entry) => entry.isDirectory()).map((entry) => entry.name);
    if (available.includes(name)) return import(path.join(root, name, "benchmark.mjs"));
    console.log(
        `Usage: yarn benchmark <name> [--since DATE] [--branch NAME] [--size GIB] [--record]\n\nBenchmarks: ${available.join(", ")}`,
    );
    process.exit(name ? 1 : 0);
}

/** Appends the measurements to the benchmark's results.jsonl, with the commit they measured. */
async function record(name, options, metrics) {
    const commit = execFileSync("git", ["rev-parse", "--short", "HEAD"], { cwd: root, encoding: "utf8" }).trim();
    const entry = { at: new Date().toISOString(), commit, options: { ...options, record: undefined }, metrics };
    await fs.appendFile(path.join(root, name, "results.jsonl"), `${JSON.stringify(entry)}\n`);
}

const { positionals, values } = parseArgs({
    allowPositionals: true,
    options: {
        record: { type: "boolean" },
        since: { type: "string" },
        branch: { type: "string" },
        size: { type: "string" },
    },
});
const benchmark = await load(positionals[0]);
const { metrics, details = [] } = await benchmark.measure(values);
const verdicts = judge(benchmark.goals, metrics);
console.log(report(benchmark.title, verdicts, details));
if (values.record) await record(positionals[0], values, metrics);
process.exitCode = verdicts.every(({ met }) => met) ? 0 : 1;

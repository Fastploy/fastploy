// How long the check before a push takes on a developer's machine. `yarn verify` runs the static checks and the
// tests that the branch's changes reach; CI then runs every test and the whole-project quality check, which the
// change has to pass to merge. See tools/benchmark/README.md.
import { spawnSync } from "node:child_process";

export const title = "Local check before a push: yarn verify";

export const goals = [
    { metric: "verifyMinutes", label: "yarn verify on this branch", target: 5, unit: "min" },
    { metric: "verifyPassed", label: "yarn verify passed", target: 1, unit: "", lowerIsBetter: false },
];

export async function measure() {
    const started = Date.now();
    const { status } = spawnSync("yarn", ["verify"], { stdio: "inherit" });
    return { metrics: { verifyMinutes: (Date.now() - started) / 60_000, verifyPassed: status === 0 ? 1 : 0 } };
}

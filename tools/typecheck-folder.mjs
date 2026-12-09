#!/usr/bin/env node
/**
 * Typechecks folders with a stricter TypeScript project, which the newer folders have had from their first file:
 * noUncheckedIndexedAccess for src/api, src/shared/api and src/shared/contracts (tsconfig.api.json), and for src/worker
 * (tsconfig.worker.json):
 *
 *     node tools/typecheck-folder.mjs tsconfig.worker.json src/worker/
 *
 * TypeScript also checks every file a program imports, so the program reports the src/server and src/shared files
 * the folders import and that predate the flag. Their findings under it are left out here; tsconfig.json checks
 * those files with the project's own flags.
 */
import { spawnSync } from "node:child_process";

const FILE_DIAGNOSTIC = /^(?<file>[^\s(][^(]*)\(\d+,\d+\): error TS\d+:/;
const GLOBAL_DIAGNOSTIC = /^error TS\d+:/;

/** The diagnostics in tsc's output that the folders own, each with its continuation lines, and global ones. */
export function ownDiagnostics(output, folders) {
    const kept = [];
    let keeping = false;
    for (const line of output.split("\n")) {
        const diagnostic = FILE_DIAGNOSTIC.exec(line);
        if (diagnostic) keeping = folders.some((folder) => diagnostic.groups.file.startsWith(folder));
        else if (GLOBAL_DIAGNOSTIC.test(line)) keeping = true;
        else if (!/^\s/.test(line)) keeping = false;
        if (keeping) kept.push(line);
    }
    return kept;
}

/** Whether tsc failed without naming a file or a global diagnostic, as when it crashes. */
export function failedWithoutDiagnostics(status, output) {
    if (status === 0) return false;
    return !output.split("\n").some((line) => FILE_DIAGNOSTIC.test(line) || GLOBAL_DIAGNOSTIC.test(line));
}

/**
 * What a tsc run means for the folders: their own diagnostics and exit code 1, all of tsc's output and its exit code
 * when it failed without naming one, or nothing to print and 0.
 */
export function verdict(result, folders) {
    if (result.error) throw result.error;
    const output = `${result.stdout}${result.stderr}`;
    const own = ownDiagnostics(output, folders);
    if (own.length) return { print: own.join("\n"), exitCode: 1 };
    if (failedWithoutDiagnostics(result.status, output)) return { print: output, exitCode: result.status ?? 1 };
    return { exitCode: 0 };
}

function run([project, ...folders]) {
    if (!project || folders.length === 0)
        throw new Error("Usage: node tools/typecheck-folder.mjs <tsconfig> <folder/>...");
    const result = spawnSync("tsc", ["--noEmit", "--pretty", "false", "-p", project], { encoding: "utf8" });
    const { print, exitCode } = verdict(result, folders);
    if (print) console.log(print);
    process.exitCode = exitCode;
}

if (import.meta.main) run(process.argv.slice(2));

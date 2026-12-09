#!/usr/bin/env node
/**
 * agent/third_party/remotedialer is remotedialer v0.6.2 with one change, the bounded read buffer in readbuffer.go
 * (its README.md). This checks the copy against the published module, which `go mod download` fetches: every other
 * file is the upstream one byte for byte, and the copy holds nothing upstream does not but its README. Run it after
 * a change to the copy, and when a dependency update raises remotedialer in agent/go.mod, whose replace directive
 * keeps the copy in use until it is dropped.
 */
import { execFileSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const UPSTREAM = "github.com/rancher/remotedialer@v0.6.2";
const COPY = "agent/third_party/remotedialer";
/** The one file the copy changes, and what the change adds. */
const CHANGED = { file: "readbuffer.go", marker: "ErrUnreadLimit" };
/** Files of the copy that upstream does not have. */
const OWN = ["README.md"];

/** The files of the module the copy keeps: its non-test Go sources at the root and in metrics/, go.mod and LICENSE. */
function moduleFiles(directory) {
    const goFiles = (folder) =>
        readdirSync(path.join(directory, folder))
            .filter((name) => name.endsWith(".go") && !name.endsWith("_test.go"))
            .map((name) => path.posix.join(folder, name));
    return [...goFiles("."), ...goFiles("metrics"), "go.mod", "LICENSE"].map((file) => path.posix.normalize(file));
}

/** What differs in one upstream file of the copy, or undefined when it is as it should be. */
function fileDrift(upstreamDirectory, copyDirectory, file) {
    const copied = path.join(copyDirectory, file);
    if (!existsSync(copied)) return `${file} is missing from the copy.`;
    const same = readFileSync(copied).equals(readFileSync(path.join(upstreamDirectory, file)));
    if (file !== CHANGED.file) return same ? undefined : `${file} differs from upstream.`;
    if (same) return `${file} lost its change: it is upstream's.`;
    return readFileSync(copied, "utf8").includes(CHANGED.marker)
        ? undefined
        : `${file} differs from upstream without ${CHANGED.marker}.`;
}

/** What differs between the copy and the upstream module, as sentences; none when the copy is as it should be. */
export function driftOf(upstreamDirectory, copyDirectory) {
    const upstream = moduleFiles(upstreamDirectory);
    const own = (file) => existsSync(path.join(copyDirectory, file));
    return [
        ...upstream.map((file) => fileDrift(upstreamDirectory, copyDirectory, file)),
        ...moduleFiles(copyDirectory)
            .filter((file) => !upstream.includes(file))
            .map((file) => `${file} is in the copy only.`),
        ...OWN.filter((file) => !own(file)).map((file) => `${file}, which says what the copy changes, is missing.`),
    ].filter((finding) => finding !== undefined);
}

function main() {
    const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
    const download = JSON.parse(
        execFileSync("go", ["mod", "download", "-json", UPSTREAM], { cwd: path.join(root, "agent"), encoding: "utf8" }),
    );
    const findings = driftOf(download.Dir, path.join(root, COPY));
    for (const finding of findings) console.error(finding);
    if (findings.length > 0) process.exit(1);
    console.log(`${COPY} is ${UPSTREAM} with its one change.`);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) main();

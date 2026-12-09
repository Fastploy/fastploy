#!/usr/bin/env node
/**
 * The Server bundle: bundle.json, built for each release from setup/server-bundle/. It pins the
 * Agent and the runtime every Server runs (containerd, its runc shim, runc, fastploy-proxy and fastploy-init), each
 * binary by architecture with its SHA-256 and size. The signed release.json pins bundle.json by SHA-256
 * (tools/release-manifest.mjs), and a Server's Agent checks every byte against those pins (agent/internal/bundle). The
 * bundle takes the Agent's version, which tools/agent-version.mjs raises whenever setup/server-bundle/ changes, so one
 * version line covers both. containerd, its shim and runc are upstream's own builds: the release downloads each from
 * the address bundle.base.json gives and refuses one whose SHA-256 is not the one pinned there.
 *
 * tools/release.mjs builds it into the release. `node tools/server-bundle.mjs check` checks setup/server-bundle/, and
 * `node tools/server-bundle.mjs runtime DIR [ARCHITECTURE]` puts the runtime's programs for one architecture (amd64 by
 * default) in DIR, downloaded and checked as the release does, for the go-integration job and the runtime drill.
 */
import { createHash } from "node:crypto";
import { chmod, mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { gunzipSync } from "node:zlib";

const BUNDLE_SOURCE = "setup/server-bundle";
/** How long a bundle is valid from its issue; the Agent refuses one expired. */
const VALIDITY_DAYS = 180;
const ARCHITECTURES = ["amd64", "arm64"];
const VERSION = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;
const UPSTREAM_VERSION = /^v(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;
/** The runtime's components that follow an upstream release, pinned by that release's tag. */
const UPSTREAM = ["containerd", "containerd-shim-runc-v2", "runc"];
/**
 * The upstream downloads, by the component whose `download` and `sha256` pin them, and the programs each holds: a
 * program's path in a .tar.gz archive, or null for a download that is the program itself. containerd's archive also
 * carries its runc shim.
 */
const DOWNLOADS = {
    containerd: { containerd: "bin/containerd", "containerd-shim-runc-v2": "bin/containerd-shim-runc-v2" },
    runc: { runc: null },
};
/** The runtime's components Fastploy builds, which take the bundle's version. */
const FASTPLOY = ["fastploy-proxy", "fastploy-init"];
const RUNTIME_COMPONENTS = [...UPSTREAM, ...FASTPLOY];

const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex");
const isSha256 = (value) => /^[a-f0-9]{64}$/.test(value ?? "");

function fail(message) {
    throw new Error(`${BUNDLE_SOURCE}: ${message}`);
}

/**
 * Why an upstream download's pins are refused, or undefined: its address for the pinned tag and both SHA-256. The
 * SHA-256, not the address, is what makes the download trusted.
 */
function downloadProblem(name, component) {
    const address = component.download ?? "";
    if (!URL.canParse(address) || !address.includes(`/${component.version}/`) || !address.includes("{architecture}"))
        return `runtime.${name}.download is the address of its ${component.version} release, with {architecture}.`;
    const sums = component.sha256 ?? {};
    if (Object.keys(sums).sort().join() !== ARCHITECTURES.join() || !Object.values(sums).every(isSha256))
        return `runtime.${name}.sha256 pins the download of each of ${ARCHITECTURES.join(", ")}.`;
    return undefined;
}

/** The fields a runtime component of bundle.base.json may hold. */
function allowedFields(name) {
    if (DOWNLOADS[name]) return ["version", "download", "sha256"];
    return UPSTREAM.includes(name) ? ["version"] : ["version", "shipped"];
}

/** Why a runtime component of bundle.base.json is refused, or undefined. */
function componentProblem(name, component) {
    const allowed = allowedFields(name);
    const extra = Object.keys(component ?? {}).filter((key) => !allowed.includes(key));
    if (!component || extra.length) return `runtime.${name} holds only ${allowed.join(", ")}.`;
    if (component.shipped !== undefined && component.shipped !== false)
        return `runtime.${name}.shipped is false while its binaries are not built, or absent.`;
    if (FASTPLOY.includes(name))
        return component.version === undefined ? undefined : `runtime.${name} takes the bundle's version.`;
    if (!UPSTREAM_VERSION.test(component.version ?? ""))
        return `runtime.${name}.version is an upstream release tag like v2.4.3.`;
    return DOWNLOADS[name] ? downloadProblem(name, component) : undefined;
}

export function parseBundleBase(base) {
    if (base?.schema !== 1) fail("bundle.base.json is schema 1.");
    const extra = Object.keys(base).filter((key) => !["$comment", "schema", "runtime"].includes(key));
    if (extra.length) fail(`bundle.base.json holds only the schema and the runtime, not ${extra.join(", ")}.`);
    const names = Object.keys(base.runtime ?? {}).sort();
    if (names.join() !== [...RUNTIME_COMPONENTS].sort().join())
        fail(`runtime lists exactly ${RUNTIME_COMPONENTS.join(", ")}.`);
    for (const name of RUNTIME_COMPONENTS) {
        const problem = componentProblem(name, base.runtime[name]);
        if (problem) fail(problem);
    }
    if (base.runtime["containerd-shim-runc-v2"].version !== base.runtime.containerd.version)
        fail("runtime.containerd-shim-runc-v2 ships with containerd, so it takes containerd's version.");
    return base;
}

/** setup/server-bundle/bundle.base.json of `repository`, checked. */
export async function readBundleSource(repository) {
    return parseBundleBase(
        JSON.parse(await readFile(path.join(repository, BUNDLE_SOURCE, "bundle.base.json"), "utf8")),
    );
}

/** The names of the binaries a release must build for this base: the Agent's and every shipped component's. */
export function shippedBinaries(base) {
    return ["fastploy-agent", ...RUNTIME_COMPONENTS.filter((name) => base.runtime[name].shipped !== false)];
}

/** A component's binary for each architecture, by SHA-256 and size; `{}` while it is not shipped. */
function pinned(name, files) {
    return Object.fromEntries(
        ARCHITECTURES.map((architecture) => {
            const bytes = files[architecture];
            if (!bytes?.length) throw new Error(`The Server bundle needs ${name} for ${architecture}.`);
            return [architecture, { sha256: sha256(bytes), size: bytes.length }];
        }),
    );
}

/**
 * bundle.json for `version` issued at `issuedAt`: the Agent and each runtime component with its version and its
 * binaries' SHA-256 and size, from `binaries` (by name, then architecture), and the expiry 180 days on.
 */
export function createBundle({ base, version, issuedAt, binaries }) {
    if (!VERSION.test(version ?? "")) throw new Error("The Server bundle takes the Agent's stable semantic version.");
    const issued = new Date(Math.floor(issuedAt.getTime() / 1000) * 1000);
    const shipped = new Set(shippedBinaries(base));
    const component = (name, componentVersion) => ({
        version: componentVersion,
        binaries: shipped.has(name) ? pinned(name, binaries[name] ?? {}) : {},
    });
    return {
        schema: 1,
        version,
        issuedAt: issued.toISOString().replace(".000Z", "Z"),
        expiresAt: new Date(issued.getTime() + VALIDITY_DAYS * 86_400_000).toISOString().replace(".000Z", "Z"),
        agent: component("fastploy-agent", version),
        runtime: Object.fromEntries(
            RUNTIME_COMPONENTS.map((name) => [name, component(name, base.runtime[name].version ?? version)]),
        ),
    };
}

/**
 * Writes DIRECTORY/bundle/bundle.json for a release whose binaries are in DIRECTORY/artifacts as
 * `<name>-linux-<architecture>`, and returns bundle.json's exact bytes, which release.json pins.
 */
export async function writeBundle(repository, directory, { version, issuedAt }) {
    const base = await readBundleSource(repository);
    const binaries = {};
    for (const name of shippedBinaries(base)) {
        binaries[name] = {};
        for (const architecture of ARCHITECTURES) {
            binaries[name][architecture] = await readFile(
                path.join(directory, "artifacts", `${name}-linux-${architecture}`),
            );
        }
    }
    const bundle = createBundle({ base, version, issuedAt, binaries });
    const bytes = Buffer.from(`${JSON.stringify(bundle, null, 4)}\n`);
    await mkdir(path.join(directory, "bundle"), { recursive: true });
    await writeFile(path.join(directory, "bundle", "bundle.json"), bytes);
    return { version, bytes };
}

/** Downloads a file, trying three times with growing pauses so a brief upstream failure does not fail the release. */
export async function download(url, attempt = 1) {
    try {
        const response = await fetch(url, { signal: AbortSignal.timeout(120_000) });
        if (response.ok) return Buffer.from(await response.arrayBuffer());
        throw new Error(`Download failed with HTTP ${response.status}: ${url}`);
    } catch (error) {
        if (attempt === 3) throw error;
        await delay(1_000 * 2 ** (attempt - 1));
        return download(url, attempt + 1);
    }
}

/** A header field of a tar archive: its bytes up to the first NUL. */
const tarField = (header, start, length) =>
    header
        .subarray(start, start + length)
        .toString("utf8")
        .split("\0")[0];

/** The path a pax extended header (`x`) gives the entry after it, or undefined. */
const paxPath = (records) => /(?:^|\n)\d+ path=([^\n]*)\n/.exec(records.toString("utf8"))?.[1];

/** Each entry of a tar archive: its header, its type and its data. */
function* tarEntries(tar) {
    for (let offset = 0; offset + 512 <= tar.length; ) {
        const header = tar.subarray(offset, offset + 512);
        if (header.every((byte) => byte === 0)) return;
        const size = Number.parseInt(tarField(header, 124, 12).trim() || "0", 8);
        yield { header, type: tarField(header, 156, 1), data: tar.subarray(offset + 512, offset + 512 + size) };
        offset += 512 + Math.ceil(size / 512) * 512;
    }
}

/** An entry's path from its header: the name, under the ustar prefix when there is one. */
function headerPath(header) {
    const prefix = tarField(header, 257, 6) === "ustar" ? tarField(header, 345, 155) : "";
    return [prefix, tarField(header, 0, 100)].filter(Boolean).join("/");
}

/**
 * The regular files of a .tar.gz archive whose paths are in `wanted`, by path. Long paths are read in each format tar
 * writes them: the ustar prefix, GNU's long name entry (`L`) and a pax extended header (`x`), which name the entry after
 * them.
 */
export function extractFiles(archive, wanted) {
    const files = {};
    let longName;
    for (const { header, type, data } of tarEntries(gunzipSync(archive))) {
        if (type === "L" || type === "x") {
            longName = type === "L" ? data.toString("utf8").split("\0")[0] : paxPath(data);
            continue;
        }
        const name = (longName ?? headerPath(header)).replace(/^\.\//, "");
        longName = undefined;
        if (wanted.includes(name) && ["0", ""].includes(type)) files[name] = Buffer.from(data);
    }
    return files;
}

/** The programs a checked download holds, by name: taken out of an archive, or the download itself. */
function programsIn(url, bytes, contents) {
    const archived = Object.values(contents).filter(Boolean);
    const files = archived.length ? extractFiles(bytes, archived) : {};
    return Object.entries(contents).map(([name, member]) => {
        const program = member ? files[member] : bytes;
        if (!program?.length) throw new Error(`${url} holds no ${member}.`);
        return [name, program];
    });
}

/**
 * The runtime's upstream programs for each of `architectures` (by name, then architecture): every download at the
 * address bundle.base.json pins, refused unless its SHA-256 is the pinned one, its programs taken out of it.
 */
export async function fetchRuntime(base, architectures = ARCHITECTURES, fetchFile = download) {
    const programs = {};
    for (const [source, contents] of Object.entries(DOWNLOADS)) {
        const { download: address, sha256: sums } = base.runtime[source];
        for (const architecture of architectures) {
            const url = address.replaceAll("{architecture}", architecture);
            const bytes = await fetchFile(url);
            if (sha256(bytes) !== sums[architecture])
                throw new Error(`${url} does not match the SHA-256 setup/server-bundle/bundle.base.json pins.`);
            for (const [name, program] of programsIn(url, bytes, contents))
                programs[name] = { ...programs[name], [architecture]: program };
        }
    }
    return programs;
}

/** Writes the runtime's upstream programs into a release, as DIRECTORY/artifacts/<name>-linux-<architecture>. */
export async function writeRuntime(repository, directory, fetchFile = download) {
    const programs = await fetchRuntime(await readBundleSource(repository), ARCHITECTURES, fetchFile);
    await mkdir(path.join(directory, "artifacts"), { recursive: true });
    for (const [name, files] of Object.entries(programs)) {
        for (const [architecture, bytes] of Object.entries(files)) {
            await writeFile(path.join(directory, "artifacts", `${name}-linux-${architecture}`), bytes, { mode: 0o755 });
        }
    }
}

/** `runtime DIR [ARCHITECTURE]`: the runtime's programs for one architecture, by their own names, in DIR. */
async function writeRuntimePrograms(repository, directory, architecture = "amd64") {
    if (!directory || !ARCHITECTURES.includes(architecture))
        throw new Error("Usage: node tools/server-bundle.mjs runtime DIR [amd64|arm64]");
    const base = await readBundleSource(repository);
    const programs = await fetchRuntime(base, [architecture]);
    await mkdir(directory, { recursive: true });
    for (const [name, files] of Object.entries(programs)) {
        await writeFile(path.join(directory, name), files[architecture]);
        await chmod(path.join(directory, name), 0o755);
    }
    const pins = UPSTREAM.map((name) => `${name} ${base.runtime[name].version}`).join(", ");
    console.log(`${pins} for ${architecture} in ${directory}, checked against their pinned SHA-256.`);
}

if (import.meta.main) {
    const repository = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
    const [command, ...rest] = process.argv.slice(2);
    if (command === "runtime") {
        await writeRuntimePrograms(repository, ...rest);
    } else if (command === "check") {
        const base = await readBundleSource(repository);
        const pins = UPSTREAM.map((name) => `${name} ${base.runtime[name].version}`).join(", ");
        console.log(`${BUNDLE_SOURCE} is valid: ${pins}; shipped: ${shippedBinaries(base).join(", ")}.`);
    } else {
        throw new Error("Usage: node tools/server-bundle.mjs check | runtime DIR [amd64|arm64]");
    }
}

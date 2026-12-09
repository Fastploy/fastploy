import { createHash } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { signedByFastploy } from "../../integrations/deploy-action/release-signature.mjs";
import { send } from "./api";
import { CLI_VERSION, type CliContext, readJson, writePrivateJson } from "./context";
import { CliError } from "./errors";
import { installDir, runsFromInstallDir } from "./install";

type Release = { version: string; sha256: string; file: string };

const DAY_MS = 24 * 60 * 60 * 1000;

/** Anything but a tarball named by version and checksum is refused. */
export function parseRelease(data: unknown): Release {
    const release = (data ?? {}) as Partial<Release>;
    const valid =
        typeof release.version === "string" &&
        /^\d+\.\d+\.\d+$/.test(release.version) &&
        typeof release.sha256 === "string" &&
        /^[a-f0-9]{64}$/.test(release.sha256) &&
        release.file === `fastploy-${release.version}-${release.sha256}.tgz`;
    if (!valid)
        throw new CliError("The release description latest.json is invalid; nothing was installed.", "invalid_release");
    return release as Release;
}

export function newerVersion(candidate: string, current: string) {
    const [a, b] = [candidate, current].map((version) => version.split(/[.-]/).slice(0, 3).map(Number));
    const index = a.findIndex((part, position) => part !== b[position]);
    return index !== -1 && a[index] > b[index];
}

async function download(context: CliContext, url: string, limit: number, timeoutMs?: number) {
    const response = await send(context, url, { cache: "no-store" }, timeoutMs);
    if (!response.ok || !response.body)
        throw new CliError(`Downloading ${url} failed (${response.status}).`, "download_failed");
    const chunks: Uint8Array[] = [];
    let size = 0;
    for await (const chunk of response.body) {
        size += chunk.length;
        if (size > limit)
            throw new CliError("The release is larger than expected; nothing was installed.", "download_failed");
        chunks.push(chunk);
    }
    return Buffer.concat(chunks);
}

const readManifest = (context: CliContext, timeoutMs?: number) =>
    download(context, `${context.origin}/cli/latest.json`, 4096, timeoutMs);

/** For notices and checks that install nothing. */
export async function latestRelease(context: CliContext, timeoutMs?: number) {
    return parseRelease(JSON.parse((await readManifest(context, timeoutMs)).toString("utf8")));
}

/**
 * The control plane serves the signature but cannot make one, so it cannot hand this CLI a tarball Fastploy did not
 * release.
 */
export async function signedLatestRelease(context: CliContext) {
    const [bytes, signature] = await Promise.all([
        readManifest(context),
        download(context, `${context.origin}/cli/latest.json.sig`, 1024).catch(() => undefined),
    ]);
    if (!signature || !signedByFastploy(bytes, signature.toString("utf8")))
        throw new CliError(
            "This release is not signed with Fastploy's release key; nothing was installed.",
            "unsigned_release",
        );
    return parseRelease(JSON.parse(bytes.toString("utf8")));
}

/**
 * Without install scripts. npm still fetches its one dependency, the keychain binding, which works with any Node
 * version.
 */
export async function installRelease(context: CliContext, release: Release) {
    const bytes = await download(context, `${context.origin}/cli/${release.file}`, 25 * 1024 * 1024);
    if (createHash("sha256").update(bytes).digest("hex") !== release.sha256)
        throw new CliError("The download does not match its checksum; nothing was installed.", "checksum_mismatch");
    const dir = await mkdtemp(path.join(tmpdir(), "fastploy-update-"));
    try {
        const file = path.join(dir, release.file);
        await writeFile(file, bytes, { mode: 0o600 });
        const npm = context.platform === "win32" ? "npm.cmd" : "npm";
        const prefix = installDir(context);
        const status = context.exec(npm, [
            "install",
            "--global",
            "--prefix",
            prefix,
            "--ignore-scripts",
            "--no-audit",
            "--no-fund",
            file,
        ]);
        if (status !== 0)
            throw new CliError(
                `npm could not install the update into ${prefix}. Check that you may write there, then retry.`,
                "install_failed",
            );
    } finally {
        await rm(dir, { recursive: true, force: true });
    }
}

/** Never with --json, in CI, or for a development build, and never fails the command. */
export async function updateNotice(context: CliContext): Promise<string | undefined> {
    if (context.json || context.env.CI || context.env.FASTPLOY_NO_UPDATE_CHECK || CLI_VERSION.includes("-")) return;
    const file = path.join(context.configDir, "update-check.json");
    let cached = await readJson<{ checkedAt: number; latest: string }>(file);
    if (!cached || context.now() - cached.checkedAt > DAY_MS) {
        const latest = await latestRelease(context, 3000).catch(() => undefined);
        if (!latest) return;
        cached = { checkedAt: context.now(), latest: latest.version };
        await writePrivateJson(file, cached).catch(() => undefined);
    }
    if (newerVersion(cached.latest, CLI_VERSION))
        return `Fastploy CLI ${cached.latest} is available (this is ${CLI_VERSION}). Run fastploy update.`;
    if (!runsFromInstallDir(context, context.cliDir))
        return `This Fastploy CLI is in a global folder of one Node.js version, so each Node.js version keeps its own copy. Run fastploy update to move it to ${installDir(context)}.`;
    return undefined;
}

import { readdirSync, realpathSync } from "node:fs";
import { appendFile, lstat, mkdir, readFile, readlink, rm } from "node:fs/promises";
import path from "node:path";
import type { Env } from "./context";

type InstallPlace = { home: string; env: Env; platform: NodeJS.Platform; execPath: string };

const HOMEPAGE = "https://app.fastploy.com";

/**
 * npm's global directory belongs to a Node version, so with a version manager every Node had its own copy and a new
 * terminal ran an old one.
 */
export function installDir({ home, env }: Pick<InstallPlace, "home" | "env">) {
    return env.FASTPLOY_HOME || path.join(home, ".fastploy");
}

/** npm puts commands at the prefix itself on Windows. */
export function binDir(place: Pick<InstallPlace, "home" | "env" | "platform">) {
    return place.platform === "win32" ? installDir(place) : path.join(installDir(place), "bin");
}

/** So what runs next is that copy, not whichever `fastploy` PATH finds first. */
export function installedCommand(place: Pick<InstallPlace, "home" | "env" | "platform">) {
    return path.join(binDir(place), place.platform === "win32" ? "fastploy.cmd" : "fastploy");
}

function real(file: string) {
    try {
        return realpathSync(file);
    } catch {
        return path.resolve(file);
    }
}

export function runsFromInstallDir(place: InstallPlace, cliDir: string) {
    const dir = real(installDir(place));
    return real(cliDir).startsWith(`${dir}${path.sep}`);
}

function children(dir: string) {
    try {
        return readdirSync(dir).map((name) => path.join(dir, name));
    } catch {
        return [];
    }
}

/** ponytail: Volta keeps global packages its own way and is not searched; `volta uninstall fastploy` removes one. */
function nodePrefixes({ home, env, platform, execPath }: InstallPlace) {
    if (platform === "win32") return [path.join(env.APPDATA ?? path.join(home, "AppData", "Roaming"), "npm")];
    const fnm = [
        env.FNM_DIR,
        path.join(home, ".local", "share", "fnm"),
        path.join(home, "Library", "Application Support", "fnm"),
    ];
    return [
        path.dirname(path.dirname(execPath)),
        ...[env.NPM_CONFIG_PREFIX, env.npm_config_prefix].filter((prefix): prefix is string => !!prefix),
        ...fnm.flatMap((root) =>
            root ? children(path.join(root, "node-versions")).map((dir) => path.join(dir, "installation")) : [],
        ),
        ...children(path.join(env.NVM_DIR || path.join(home, ".nvm"), "versions", "node")),
        ...children(path.join(home, ".asdf", "installs", "nodejs")),
    ];
}

function copyAt(prefix: string, platform: NodeJS.Platform) {
    return platform === "win32"
        ? {
              dir: path.join(prefix, "node_modules", "fastploy"),
              commands: ["fastploy", "fastploy.cmd", "fastploy.ps1"].map((name) => path.join(prefix, name)),
          }
        : {
              dir: path.join(prefix, "lib", "node_modules", "fastploy"),
              commands: [path.join(prefix, "bin", "fastploy")],
          };
}

export type OldCopy = { dir: string; version: string; commands: string[] };

/** Another package named fastploy is someone else's. */
async function versionAt(dir: string) {
    const manifest = await readFile(path.join(dir, "package.json"), "utf8").catch(() => "");
    try {
        const { name, version, homepage } = JSON.parse(manifest) as Record<string, unknown>;
        return name === "fastploy" && homepage === HOMEPAGE && typeof version === "string" ? version : undefined;
    } catch {
        return undefined;
    }
}

/** From before the CLI had its own directory; the one in installDir replaces them. */
export async function oldCopies(place: InstallPlace): Promise<OldCopy[]> {
    const own = real(installDir(place));
    const prefixes = [...new Set(nodePrefixes(place).map(real))].filter((prefix) => prefix !== own);
    const found = await Promise.all(
        prefixes.map(async (prefix) => {
            const { dir, commands } = copyAt(prefix, place.platform);
            const version = await versionAt(dir);
            return version ? [{ dir, version, commands }] : [];
        }),
    );
    return found.flat();
}

/** Rather than anything else of that name. */
async function launchesFastploy(file: string) {
    const stat = await lstat(file).catch(() => undefined);
    if (!stat) return false;
    const target = stat.isSymbolicLink()
        ? await readlink(file)
        : stat.size < 64 * 1024
          ? await readFile(file, "utf8")
          : "";
    return /node_modules[\\/]fastploy[\\/]/.test(target);
}

/** One Fastploy may not delete, such as a system directory, is reported. */
export async function removeOldCopies(place: InstallPlace) {
    const copies = await oldCopies(place);
    const results = await Promise.all(
        copies.map(async (copy) => {
            try {
                for (const command of copy.commands)
                    if (await launchesFastploy(command)) await rm(command, { force: true });
                await rm(copy.dir, { recursive: true, force: true });
                return { removed: copy };
            } catch {
                return { failed: copy };
            }
        }),
    );
    return {
        removed: results.flatMap(({ removed }) => (removed ? [removed] : [])),
        failed: results.flatMap(({ failed }) => (failed ? [failed] : [])),
    };
}

export function onPath(place: Pick<InstallPlace, "home" | "env" | "platform">) {
    const dir = real(binDir(place));
    const separator = place.platform === "win32" ? ";" : ":";
    return (place.env.PATH ?? "").split(separator).some((entry) => entry && real(entry) === dir);
}

function profile({ home, env }: Pick<InstallPlace, "home" | "env">, bin: string) {
    const shown = bin.startsWith(`${home}${path.sep}`) ? `$HOME${bin.slice(home.length)}` : bin;
    const shell = path.basename(env.SHELL ?? "");
    if (shell === "fish")
        return { file: path.join(home, ".config", "fish", "conf.d", "fastploy.fish"), line: `fish_add_path ${shown}` };
    const file = { zsh: ".zshrc", bash: ".bashrc" }[shell] ?? ".profile";
    return { file: path.join(home, file), line: `export PATH="${shown}:$PATH"` };
}

/**
 * At the end of the shell's startup file, after what version managers add, so `fastploy` is this copy. Nothing on
 * Windows, or with FASTPLOY_NO_MODIFY_PATH. Returns the file it changed, or the line to add by hand.
 */
export async function addToPath(place: Pick<InstallPlace, "home" | "env" | "platform">) {
    const bin = binDir(place);
    if (onPath(place)) return { onPath: true as const };
    const { file, line } = profile(place, bin);
    if (place.platform === "win32" || place.env.FASTPLOY_NO_MODIFY_PATH) return { onPath: false as const, line };
    const current = await readFile(file, "utf8").catch(() => "");
    if (!current.includes(line)) {
        await mkdir(path.dirname(file), { recursive: true });
        await appendFile(file, `${current && !current.endsWith("\n") ? "\n" : ""}\n# Fastploy CLI\n${line}\n`);
    }
    return { onPath: false as const, file, line };
}

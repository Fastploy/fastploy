import { existsSync, realpathSync } from "node:fs";
import { cp, lstat, mkdir, readdir, readFile, readlink, rm, symlink, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { type Agent, globalSkillDir, type Place } from "./agents";
import { CliError } from "./errors";

export const SKILL_NAME = "fastploy";
const START = "<!-- fastploy:start -->";
const END = "<!-- fastploy:end -->";
export const INSTRUCTIONS = `${START}
Before deploying with Fastploy, run \`fastploy doctor --json\` and follow the fastploy skill (\`fastploy skill show\`). Never print, log or ask for secret values; \`fastploy env request\` lets a person enter them.
${END}`;

/** Next to the bundle when installed, next to this file in the repository. */
export function bundledSkillDir() {
    return path.join(path.dirname(fileURLToPath(import.meta.url)), "skills", SKILL_NAME);
}

export async function skillFiles(dir = bundledSkillDir()) {
    const entries = await readdir(dir, { recursive: true, withFileTypes: true });
    const files = entries.filter((entry) => entry.isFile()).map((entry) => path.join(entry.parentPath, entry.name));
    return new Map(
        await Promise.all(files.map(async (file) => [path.relative(dir, file), await readFile(file, "utf8")] as const)),
    );
}

export type Step = { path: string; action: "written" | "linked" | "copied" | "current" | "shared"; target?: string };
type Planned = Step & { apply?: () => Promise<void> };

/** Anything else is someone else's. */
async function isOurs(dir: string) {
    const skill = await readFile(path.join(dir, "SKILL.md"), "utf8").catch(() => "");
    return new RegExp(`^---\\n(?:.*\\n)*?name: ${SKILL_NAME}\\n`).test(skill);
}

async function writeSkill(dir: string, files: Map<string, string>) {
    await rm(dir, { recursive: true, force: true });
    for (const [file, content] of files) {
        await mkdir(path.dirname(path.join(dir, file)), { recursive: true });
        await writeFile(path.join(dir, file), content);
    }
}

export async function sameFiles(dir: string, files: Map<string, string>) {
    if (!existsSync(dir)) return false;
    const current = await skillFiles(dir).catch(() => new Map<string, string>());
    return current.size === files.size && [...files].every(([file, content]) => current.get(file) === content);
}

async function planCanonical(dir: string, files: Map<string, string>, force: boolean): Promise<Planned> {
    if (await sameFiles(dir, files)) return { path: dir, action: "current" };
    if (existsSync(dir) && !(await isOurs(dir)) && !force)
        throw new CliError(`${dir} holds another skill. Pass --force to replace it.`, "exists");
    return { path: dir, action: "written", apply: () => writeSkill(dir, files) };
}

function resolved(file: string) {
    try {
        return realpathSync(file);
    } catch {
        return path.resolve(file);
    }
}

/** So updating that copy updates every agent. Where a link cannot exist, as on Windows, it copies instead. */
async function planEntry(
    entry: string,
    canonical: string,
    options: { relative: boolean; copy: boolean; force: boolean },
): Promise<Planned> {
    if (resolved(path.dirname(entry)) === resolved(path.dirname(canonical))) return { path: entry, action: "shared" };
    const target = options.relative ? path.relative(path.dirname(entry), canonical) : canonical;
    const stat = await lstat(entry).catch(() => undefined);
    if (stat?.isSymbolicLink() && path.resolve(path.dirname(entry), await readlink(entry)) === path.resolve(canonical))
        return { path: entry, action: "current", target };
    if (stat && !stat.isSymbolicLink() && !(await isOurs(entry)) && !options.force)
        throw new CliError(`${entry} holds another skill. Pass --force to replace it.`, "exists");
    const copy = async () => cp(canonical, entry, { recursive: true });
    return {
        path: entry,
        action: options.copy ? "copied" : "linked",
        target,
        apply: async () => {
            await rm(entry, { recursive: true, force: true });
            await mkdir(path.dirname(entry), { recursive: true });
            if (options.copy) return copy();
            await symlink(target, entry, "dir").catch(copy);
        },
    };
}

function withInstructions(current: string) {
    const start = current.indexOf(START);
    const end = current.indexOf(END);
    if (start === -1 || end < start) return `${[current.trimEnd(), INSTRUCTIONS].filter(Boolean).join("\n\n")}\n`;
    return current.slice(0, start) + INSTRUCTIONS + current.slice(end + END.length);
}

async function planInstructions(file: string): Promise<Planned> {
    const current = await readFile(file, "utf8").catch(() => "");
    const next = withInstructions(current);
    if (next === current) return { path: file, action: "current" };
    return {
        path: file,
        action: "written",
        apply: async () => {
            await mkdir(path.dirname(file), { recursive: true });
            await writeFile(file, next);
        },
    };
}

type InstallOptions = {
    agents: Agent[];
    root?: string;
    place: Place & { platform: NodeJS.Platform };
    instructions: boolean;
    force: boolean;
    dryRun: boolean;
};

function guides({ agents, root, place }: InstallOptions) {
    const files = agents.flatMap((agent) => {
        if (root) return "guide" in agent ? [path.join(root, agent.guide)] : [];
        return "globalGuide" in agent ? [path.join(path.dirname(globalSkillDir(agent, place)), agent.globalGuide)] : [];
    });
    return [...new Set(files)];
}

export async function installSkill(options: InstallOptions): Promise<Step[]> {
    const { agents, root, place, force } = options;
    const canonical = root
        ? path.join(root, ".agents", "skills", SKILL_NAME)
        : path.join(place.home, ".agents", "skills", SKILL_NAME);
    const entries = agents.map((agent) =>
        root ? path.join(root, agent.project, SKILL_NAME) : path.join(globalSkillDir(agent, place), SKILL_NAME),
    );
    const linkOptions = { relative: !!root, copy: place.platform === "win32", force };
    const [first, ...rest] = await Promise.all([
        skillFiles().then((files) => planCanonical(canonical, files, force)),
        ...[...new Set(entries)].map((entry) => planEntry(entry, canonical, linkOptions)),
        ...(options.instructions ? guides(options).map(planInstructions) : []),
    ]);
    if (!options.dryRun) {
        // The one copy exists before any entry links to it or copies it.
        await first.apply?.();
        await Promise.all(rest.flatMap((step) => (step.apply ? [step.apply()] : [])));
    }
    return [first, ...rest].map(({ apply: _apply, ...step }) => step);
}

/** Links already point at the copy, and project installs change only when someone reinstalls them. */
export async function refreshSkill(agents: Agent[], place: Place): Promise<Step[]> {
    const canonical = path.join(place.home, ".agents", "skills", SKILL_NAME);
    if (!(await isOurs(canonical))) return [];
    const [files, ...copies] = await Promise.all([
        skillFiles(),
        ...agents.map(async (agent) => {
            const entry = path.join(globalSkillDir(agent, place), SKILL_NAME);
            const stat = await lstat(entry).catch(() => undefined);
            const copy = stat?.isDirectory() && resolved(entry) !== resolved(canonical) && (await isOurs(entry));
            return copy ? [entry] : [];
        }),
    ]);
    const written = await Promise.all(
        [canonical, ...new Set(copies.flat())].map(async (dir): Promise<Step[]> => {
            if (await sameFiles(dir, files)) return [];
            await writeSkill(dir, files);
            return [{ path: dir, action: "written" }];
        }),
    );
    return written.flat();
}

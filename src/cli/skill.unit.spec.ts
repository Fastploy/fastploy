import { existsSync, lstatSync, readlinkSync, realpathSync, symlinkSync } from "node:fs";
import { mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { AGENTS, detectedAgents, globalSkillDir, selectAgents } from "./agents";
import { INSTRUCTIONS, installSkill, refreshSkill, skillFiles } from "./skill";

const agent = (id: string) => AGENTS.filter((item) => item.id === id);
const temp = () => mkdtemp(path.join(tmpdir(), "fastploy-skill-"));

async function setup() {
    const home = realpathSync(await temp());
    return { home, place: { home, env: {}, platform: "linux" as NodeJS.Platform } };
}

describe("skill install", () => {
    it("writes one copy for the user and links it into each agent", async () => {
        const { home, place } = await setup();
        const agents = [...agent("claude-code"), ...agent("codex"), ...agent("universal")];
        const steps = await installSkill({ agents, place, instructions: true, force: false, dryRun: false });
        const canonical = path.join(home, ".agents", "skills", "fastploy");
        expect(steps.map(({ path: file, action }) => [path.relative(home, file), action])).toEqual([
            [".agents/skills/fastploy", "written"],
            [".claude/skills/fastploy", "linked"],
            [".codex/skills/fastploy", "linked"],
            [".agents/skills/fastploy", "shared"],
            [".claude/CLAUDE.md", "written"],
            [".codex/AGENTS.md", "written"],
        ]);
        expect(readlinkSync(path.join(home, ".claude", "skills", "fastploy"))).toBe(canonical);
        expect(await readFile(path.join(home, ".claude", "skills", "fastploy", "SKILL.md"), "utf8")).toContain(
            "name: fastploy",
        );
        expect(await readFile(path.join(home, ".codex", "AGENTS.md"), "utf8")).toBe(`${INSTRUCTIONS}\n`);

        const again = await installSkill({ agents, place, instructions: true, force: false, dryRun: false });
        expect(again.every(({ action }) => action === "current" || action === "shared")).toBe(true);
    });

    it("installs into a repository with relative links, keeping instruction files' other text", async () => {
        const { place } = await setup();
        const root = realpathSync(await temp());
        await writeFile(path.join(root, "CLAUDE.md"), "# Project\n");
        await mkdir(path.join(root, ".agents", "skills"), { recursive: true });
        symlinkSync(path.join("..", ".agents", "skills"), path.join(root, ".windsurf"), "dir");
        await installSkill({
            agents: [...agent("claude-code"), ...agent("cursor")],
            root,
            place,
            instructions: true,
            force: false,
            dryRun: false,
        });
        expect(readlinkSync(path.join(root, ".claude", "skills", "fastploy"))).toBe(
            path.join("..", "..", ".agents", "skills", "fastploy"),
        );
        expect(await readFile(path.join(root, "CLAUDE.md"), "utf8")).toBe(`# Project\n\n${INSTRUCTIONS}\n`);

        await writeFile(
            path.join(root, "CLAUDE.md"),
            `# Project\n\n${INSTRUCTIONS.replace("Never", "Do not")}\nMore\n`,
        );
        await installSkill({
            agents: agent("claude-code"),
            root,
            place,
            instructions: true,
            force: false,
            dryRun: false,
        });
        expect(await readFile(path.join(root, "CLAUDE.md"), "utf8")).toBe(`# Project\n\n${INSTRUCTIONS}\nMore\n`);
    });

    it("copies on Windows, previews without writing, and never replaces another skill without --force", async () => {
        const { home, place } = await setup();
        const dry = await installSkill({
            agents: agent("cursor"),
            place,
            instructions: false,
            force: false,
            dryRun: true,
        });
        expect(dry.map(({ action }) => action)).toEqual(["written", "linked"]);
        expect(existsSync(path.join(home, ".agents"))).toBe(false);

        const windows = { ...place, platform: "win32" as NodeJS.Platform };
        await installSkill({
            agents: agent("cursor"),
            place: windows,
            instructions: false,
            force: false,
            dryRun: false,
        });
        const copy = path.join(home, ".cursor", "skills", "fastploy");
        expect(lstatSync(copy).isDirectory()).toBe(true);

        const foreign = path.join(home, ".roo", "skills", "fastploy");
        await mkdir(foreign, { recursive: true });
        await writeFile(path.join(foreign, "SKILL.md"), "---\nname: something-else\n---\n");
        const options = { agents: agent("roo"), place, instructions: false, dryRun: false };
        await expect(installSkill({ ...options, force: false })).rejects.toThrow("holds another skill");
        await installSkill({ ...options, force: true });
        expect(lstatSync(foreign).isSymbolicLink()).toBe(true);
    });

    it("refreshes the user's copy and agents' copies after an update", async () => {
        const { home, place } = await setup();
        expect(await refreshSkill([...AGENTS], place)).toEqual([]);
        const windows = { ...place, platform: "win32" as NodeJS.Platform };
        await installSkill({
            agents: agent("cursor"),
            place: windows,
            instructions: false,
            force: false,
            dryRun: false,
        });
        const copy = path.join(home, ".cursor", "skills", "fastploy", "SKILL.md");
        await writeFile(copy, `${await readFile(copy, "utf8")}\nOld line\n`);
        const steps = await refreshSkill([...AGENTS], place);
        expect(steps.map(({ path: dir }) => path.relative(home, dir))).toEqual([".cursor/skills/fastploy"]);
        expect(await readFile(copy, "utf8")).not.toContain("Old line");
    });

    it("ships the skill, its references and the Codex metadata", async () => {
        expect([...(await skillFiles()).keys()].sort()).toEqual([
            "SKILL.md",
            "agents/openai.yaml",
            "references/file.md",
            "references/secrets.md",
        ]);
    });
});

describe("agents", () => {
    it("finds installed agents and always includes the shared directory", async () => {
        const { home, place } = await setup();
        await mkdir(path.join(home, ".claude"));
        await mkdir(path.join(home, ".cline"));
        expect(detectedAgents(place).map(({ id }) => id)).toEqual(["claude-code", "cline", "universal"]);
        expect(selectAgents("claude,codex, claude-code", place).map(({ id }) => id)).toEqual(["claude-code", "codex"]);
        expect(selectAgents("all", place)).toHaveLength(AGENTS.length);
        expect(() => selectAgents("vim", place)).toThrow("Unknown agent vim.");
        const [claude] = selectAgents("claude-code", place);
        expect(globalSkillDir(claude, { home, env: { CLAUDE_CONFIG_DIR: "/config/claude" } })).toBe(
            "/config/claude/skills",
        );
        const [goose] = selectAgents("goose", place);
        expect(globalSkillDir(goose, { home, env: { XDG_CONFIG_HOME: "/xdg" } })).toBe("/xdg/goose/skills");
    });
});

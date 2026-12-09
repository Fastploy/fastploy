import { existsSync } from "node:fs";
import path from "node:path";
import type { Env } from "./context";
import { CliError } from "./errors";

/**
 * The directory conventions are those of Vercel's skills CLI (https://github.com/vercel-labs/skills), as Zeeli Vault's
 * CLI uses them.
 */
export const AGENTS = [
    {
        id: "codex",
        name: "Codex",
        project: ".agents/skills",
        home: ".codex/skills",
        env: "CODEX_HOME",
        guide: "AGENTS.md",
        globalGuide: "AGENTS.md",
    },
    {
        id: "claude-code",
        name: "Claude Code",
        project: ".claude/skills",
        home: ".claude/skills",
        env: "CLAUDE_CONFIG_DIR",
        guide: "CLAUDE.md",
        globalGuide: "CLAUDE.md",
    },
    { id: "cursor", name: "Cursor", project: ".agents/skills", home: ".cursor/skills" },
    { id: "gemini-cli", name: "Gemini CLI", project: ".agents/skills", home: ".gemini/skills", guide: "GEMINI.md" },
    { id: "github-copilot", name: "GitHub Copilot", project: ".agents/skills", home: ".copilot/skills" },
    {
        id: "opencode",
        name: "OpenCode",
        project: ".agents/skills",
        home: ".config/opencode/skills",
        xdg: "opencode/skills",
        guide: "AGENTS.md",
    },
    { id: "windsurf", name: "Windsurf", project: ".windsurf/skills", home: ".codeium/windsurf/skills" },
    { id: "cline", name: "Cline", project: ".agents/skills", home: ".agents/skills", detect: ".cline" },
    { id: "roo", name: "Roo Code", project: ".roo/skills", home: ".roo/skills" },
    { id: "continue", name: "Continue", project: ".continue/skills", home: ".continue/skills" },
    { id: "goose", name: "Goose", project: ".goose/skills", home: ".config/goose/skills", xdg: "goose/skills" },
    {
        id: "amp",
        name: "Amp",
        project: ".agents/skills",
        home: ".config/agents/skills",
        xdg: "agents/skills",
        detect: ".config/amp",
    },
    { id: "antigravity", name: "Antigravity", project: ".agents/skills", home: ".gemini/antigravity/skills" },
    { id: "augment", name: "Augment", project: ".augment/skills", home: ".augment/skills" },
    { id: "droid", name: "Droid", project: ".agents/skills", home: ".factory/skills" },
    {
        id: "universal",
        name: "Other agents that read .agents/skills",
        project: ".agents/skills",
        home: ".agents/skills",
        guide: "AGENTS.md",
    },
] as const satisfies readonly AgentDefinition[];

type AgentDefinition = {
    id: string;
    name: string;
    project: string;
    home: string;
    /** A variable that moves the agent's configuration directory. */
    env?: string;
    /** The directory under XDG_CONFIG_HOME, when the agent follows it. */
    xdg?: string;
    /** What shows the agent is installed, when not its skills directory's parent. */
    detect?: string;
    guide?: string;
    globalGuide?: string;
};
export type Agent = (typeof AGENTS)[number];

export type Place = { home: string; env: Env };

export function globalSkillDir(agent: AgentDefinition, { home, env }: Place) {
    const moved = agent.env && env[agent.env]?.trim();
    if (moved) return path.resolve(moved, "skills");
    if (agent.xdg) return path.resolve(env.XDG_CONFIG_HOME || path.join(home, ".config"), agent.xdg);
    return path.join(home, agent.home);
}

/** Plus the shared directory every other agent reads. */
export function detectedAgents(place: Place): Agent[] {
    return AGENTS.filter(
        (agent) =>
            agent.id === "universal" ||
            existsSync(
                "detect" in agent ? path.join(place.home, agent.detect) : path.dirname(globalSkillDir(agent, place)),
            ),
    );
}

/** `auto`, `all`, or agent IDs separated by commas. */
export function selectAgents(choice: string, place: Place): Agent[] {
    if (choice === "auto") return detectedAgents(place);
    if (choice === "all") return [...AGENTS];
    return [
        ...new Set(
            choice.split(",").map((value) => {
                const id = value.trim() === "claude" ? "claude-code" : value.trim();
                const agent = AGENTS.find((item) => item.id === id);
                if (!agent)
                    throw new CliError(
                        `Unknown agent ${value}. Choose from: ${AGENTS.map(({ id: known }) => known).join(", ")}.`,
                    );
                return agent;
            }),
        ),
    ];
}

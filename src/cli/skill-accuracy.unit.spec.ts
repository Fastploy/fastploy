import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { CREDENTIAL_NAME_SUFFIXES, databaseEngines } from "@/shared/model/fastploy-file.model";
import { COMMANDS } from "./main";
import { bundledSkillDir } from "./skill";

const repository = path.join(import.meta.dirname, "..", "..");
const docs = path.join(repository, "public", "docs");
const read = (file: string) => readFileSync(file, "utf8");

/** What an agent reads: the hand-written skill, and the docs pages it links to. */
const pages = [
    path.join(bundledSkillDir(), "SKILL.md"),
    path.join(bundledSkillDir(), "references", "secrets.md"),
    ...readdirSync(docs)
        .filter((file) => file.endsWith(".md"))
        .map((file) => path.join(docs, file)),
];

const GLOBAL_OPTIONS = ["json", "yes", "url", "help", "version"];
const GROUPS = new Set(COMMANDS.map(({ name }) => name.split(" ")[0]));

/** Each `fastploy …` written in inline code or on a line of a code block, up to a pipe, `;`, `&&` or `--`. */
function invocations(text: string) {
    const code = [...text.matchAll(/`([^`\n]+)`/g)].map(([, span]) => span);
    const lines = text.split("\n").filter((line) => /^\s*(- run: |\$ )?fastploy /.test(line));
    return [...code, ...lines].flatMap((span) =>
        [...span.matchAll(/(?:^|[\s|(])fastploy ([^|;&]*)/g)].map(([, rest]) => rest.split(" -- ")[0].trim()),
    );
}

function problems(invocation: string) {
    const words = invocation.split(/\s+/);
    // Placeholders such as `fastploy COMMAND --help`, and `help` itself, which main handles.
    if (!/^[a-z]/.test(words[0]) || words[0] === "help") return [];
    const command =
        COMMANDS.find(({ name }) => name === `${words[0]} ${words[1]}`) ??
        COMMANDS.find(({ name }) => name === words[0]);
    if (!command) return GROUPS.has(words[0]) ? [] : [`fastploy ${words[0]} is no command`];
    const known = [...GLOBAL_OPTIONS, ...Object.keys(command.options ?? {})];
    return words
        .filter((word) => word.startsWith("--"))
        .map((word) =>
            word
                .slice(2)
                .split("=")[0]
                .replace(/[.,)\]]+$/, ""),
        )
        .filter((option) => option && !known.includes(option))
        .map((option) => `fastploy ${command.name} has no --${option}`);
}

describe("the agent skill and the docs it links to", () => {
    it.each(pages.map((file) => [path.relative(repository, file), file]))(
        "%s names only commands and options the CLI has",
        (_, file) => {
            expect(invocations(read(file)).flatMap(problems)).toEqual([]);
        },
    );

    it.each(pages.map((file) => [path.relative(repository, file), file]))(
        "%s names only database engines fastploy.yaml takes",
        (_, file) => {
            const named = [...read(file).matchAll(/(?:database: |db create )(?!true|false)([a-z]+)/g)].map(
                ([, engine]) => engine,
            );
            expect(named.filter((engine) => !(engine in databaseEngines))).toEqual([]);
        },
    );

    it("lists every variable name whose literal value fastploy.yaml refuses", () => {
        const secrets = read(path.join(bundledSkillDir(), "references", "secrets.md"));
        for (const suffix of CREDENTIAL_NAME_SUFFIXES) expect(secrets).toContain(`\`${suffix}\``);
    });
});

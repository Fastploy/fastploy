import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { CREDENTIAL_NAME_SUFFIXES, databaseEngines } from "@/shared/model/fastploy-file.model";
import type { Command } from "./command";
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

const GLOBAL_OPTIONS: Record<string, "string" | "boolean"> = {
    json: "boolean",
    yes: "boolean",
    url: "string",
    help: "boolean",
    version: "boolean",
};
/** `backups`, `db`, `env` and `skill` only name groups; `cron`, `deploy` and `changes` are commands too. */
const GROUPS = new Set(COMMANDS.flatMap(({ name }) => (name.includes(" ") ? [name.split(" ")[0]] : [])));

/** Each `fastploy …` written in inline code or on a line of a code block, up to a pipe, `;`, `&&` or `--`. */
function invocations(text: string) {
    const code = [...text.matchAll(/`([^`\n]+)`/g)].map(([, span]) => span);
    const lines = text.split("\n").filter((line) => /^\s*(- run: |\$ )?fastploy /.test(line));
    return [...code, ...lines].flatMap((span) =>
        [...span.matchAll(/(?:^|[\s|(])fastploy ([^|;&]*)/g)].map(([, rest]) =>
            // A table writes a pipe as `\|`, and usage lines end in `[options]`.
            rest
                .split(/ \[?-- /)[0]
                .replace(/\\$|\[options\]/g, "")
                .trim(),
        ),
    );
}

/** How many positionals its usage takes: `[service] [job]` two, `NAME...` any number. */
function positionalLimit(command: Command) {
    const usage = (command.usage ?? "")
        .split(" -- ")[0]
        .replace(/\[--[^\]]*\]/g, "")
        .replace(/--[a-z-]+ <[^>]+>/g, "")
        .replace(/\[-- <[^>]+>\]/g, "");
    const tokens = usage.split(/\s+/).filter(Boolean);
    return tokens.some((token) => token.includes("...")) ? Number.POSITIVE_INFINITY : tokens.length;
}

function optionType(command: Command, name: string) {
    const option = command.options?.[name] as { type?: "string" | "boolean" } | undefined;
    return option?.type ?? GLOBAL_OPTIONS[name];
}

/** An invocation's words as written: a quoted value, such as --project "My project", is one word. */
const wordsOf = (invocation: string) => invocation.match(/"[^"]*"|'[^']*'|\S+/g) ?? [];

const commandOf = ([first, second]: string[]) =>
    COMMANDS.find(({ name }) => name === `${first} ${second}`) ?? COMMANDS.find(({ name }) => name === first);

/**
 * Whether it names a subcommand its group lacks. Under `cron`, `deploy` or `changes`, a lowercase word is a
 * subcommand: the docs write a service as SERVICE, and a usage line as [service].
 */
const lacksSubcommand = (command: Command, [group, word = ""]: string[]) =>
    command.name === group && GROUPS.has(group) && /^[a-z]/.test(word);

function argumentProblems(command: Command, words: string[], invocation: string) {
    const { unknown, positionals } = argumentsOf(command, words.slice(command.name.split(" ").length));
    const tooMany = positionals > positionalLimit(command);
    return [
        ...unknown.map((name) => `fastploy ${command.name} has no --${name}`),
        ...(tooMany ? [`fastploy ${command.name} takes no ${positionals} arguments: fastploy ${invocation}`] : []),
    ];
}

function problems(invocation: string) {
    const written = wordsOf(invocation);
    const words = written.map((word) => word.replace(/^\[|\]$/g, ""));
    // Placeholders such as `fastploy COMMAND --help`, and `help` itself, which main handles.
    if (!/^[a-z]/.test(words[0]) || words[0] === "help") return [];
    const command = commandOf(words);
    const refused = [`fastploy ${words.slice(0, 2).join(" ")} is no command`];
    // A bare group, such as `fastploy env` commands, names no command and is no mistake.
    if (!command) return GROUPS.has(words[0]) && words.length === 1 ? [] : refused;
    if (lacksSubcommand(command, written)) return refused;
    return argumentProblems(command, words, invocation);
}

/** The words after the command: unknown options, and how many positionals, past each string option's value. */
function argumentsOf(command: Command, rest: string[]) {
    const unknown: string[] = [];
    let positionals = 0;
    for (let index = 0; index < rest.length; index += 1) {
        const word = rest[index];
        if (!word.startsWith("-")) positionals += 1;
        if (!word.startsWith("--")) continue;
        const [name, value] = word
            .slice(2)
            .replace(/[.,)]+$/, "")
            .split("=");
        const type = optionType(command, name);
        if (!type) unknown.push(name);
        else if (type === "string" && value === undefined) index += 1;
    }
    return { unknown, positionals };
}

const engines = (text: string) =>
    // `database:` as a key of fastploy.yaml: at a line's start, inside `{ }` or code, never in a sentence.
    [...text.matchAll(/(?:(?:^\s*|[{,`]\s*)database: |db create )(?!true|false)([a-z]+)/gm)]
        .map(([, engine]) => engine)
        .filter((engine) => !(engine in databaseEngines));

describe("the agent skill and the docs it links to", () => {
    it.each([
        "`fastploy db destroy DB --force`",
        "`fastploy env delete NAME --purge`",
        "`fastploy backups --bogus`",
        "`fastploy cron delete SERVICE JOB`",
        "`fastploy frobnicate`",
        "`fastploy cron delete`",
        "`fastploy deploy destroy`",
        "```sh\nfastploy deploy --no-such-flag\n```",
    ])("refuses %s", (text) => {
        const found = invocations(text);
        expect(found).toHaveLength(1);
        expect(problems(found[0])).not.toEqual([]);
    });

    it("refuses a database engine fastploy.yaml does not take", () => {
        expect(engines("db:\n  database: oracle\n")).toEqual(["oracle"]);
        expect(engines("`fastploy db create postgres`")).toEqual([]);
    });

    it.each(pages.map((file) => [path.relative(repository, file), file]))(
        "%s names only commands, options and arguments the CLI has",
        (_, file) => {
            expect(invocations(read(file)).flatMap(problems)).toEqual([]);
        },
    );

    it.each(pages.map((file) => [path.relative(repository, file), file]))(
        "%s names only database engines fastploy.yaml takes",
        (_, file) => {
            expect(engines(read(file))).toEqual([]);
        },
    );

    it("lists every variable name whose literal value fastploy.yaml refuses", () => {
        const secrets = read(path.join(bundledSkillDir(), "references", "secrets.md"));
        for (const suffix of CREDENTIAL_NAME_SUFFIXES) expect(secrets).toContain(`\`${suffix}\``);
    });
});

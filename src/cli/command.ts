import type { ParseArgsConfig } from "node:util";
import type { CliContext } from "./context";
import { CliError } from "./errors";

export type Options = NonNullable<ParseArgsConfig["options"]>;
export type Input = {
    values: Record<string, string | boolean | (string | boolean)[] | undefined>;
    positionals: string[];
    /** Such as the command `fastploy run` runs. */
    passthrough: string[];
};

export type Result = { data: unknown; text: string; exitCode?: number };

export type Command = {
    name: string;
    summary: string;
    /**
     * Whether it can change anything: what runs in Fastploy, its settings or variables, or files and keys on
     * this computer. `fastploy help --json` tells agents which commands are safe to run without asking.
     */
    changes: boolean;
    usage?: string;
    options?: Options;
    help?: Record<string, string>;
    run(context: CliContext, input: Input): Promise<Result>;
};

export function text(input: Input, name: string): string | undefined {
    const value = input.values[name];
    return typeof value === "string" ? value : undefined;
}

export function flag(input: Input, name: string): boolean {
    return input.values[name] === true;
}

export function texts(input: Input, name: string): string[] {
    const value = input.values[name];
    return Array.isArray(value) ? value.filter((item) => typeof item === "string") : [];
}

/**
 * With several and no choice, a person picks from a list; an agent is told how to choose. `explicit` asks even with
 * one, for choices that change something, such as where a repository deploys.
 */
export async function choose<T extends { id: string; name: string; slug?: string }>(
    context: CliContext,
    items: T[],
    options: { what: string; how: string; wanted?: string; explicit?: boolean },
): Promise<T> {
    const { what, how, wanted } = options;
    if (wanted) {
        const match = items.find((item) => [item.id, item.name, item.slug].includes(wanted));
        if (match) return match;
        throw new CliError(`No ${what} named ${wanted}. Choose one of: ${names(items)}.`, "not_found");
    }
    if (!items.length) throw new CliError(`There is no ${what} to choose from.`, "not_found");
    if (items.length === 1 && !options.explicit) return items[0];
    if (!context.interactive)
        throw new CliError(
            `Choose ${/^[aeiou]/i.test(what) ? "an" : "a"} ${what} ${how}: ${names(items)}.`,
            "choice_required",
            1,
            {
                choices: items.map(({ id, name }) => ({ id, name })),
            },
        );
    for (const [index, item] of items.entries()) context.log(`  ${index + 1}. ${item.name}`);
    const answer = Number(await context.prompt(`${what[0].toUpperCase()}${what.slice(1)} (1-${items.length}): `));
    const picked = items[answer - 1];
    if (!picked) throw new CliError(`Pick a number from 1 to ${items.length}.`);
    return picked;
}

function names(items: { name: string }[]) {
    return items.map(({ name }) => name).join(", ");
}

/** Words a shell reads as they are, the ones Python's shlex.quote leaves alone. */
const PLAIN_WORD = /^[\w@%+=:,./-]+$/;

/** Nothing in it expands. */
export function shellWord(word: string) {
    return PLAIN_WORD.test(word) ? word : `'${word.replaceAll("'", "'\\''")}'`;
}

/** Yes with --yes, a question for a person, exit 2 for an agent. */
export async function confirm(context: CliContext, question: string, details: Record<string, unknown> = {}) {
    if (context.yes) return;
    if (context.interactive && /^y(es)?$/i.test((await context.prompt(`${question} [y/N] `)).trim())) return;
    throw new CliError(
        context.interactive ? "Cancelled. Nothing changed." : `${question} Run again with --yes to confirm.`,
        "confirmation_required",
        2,
        details,
    );
}

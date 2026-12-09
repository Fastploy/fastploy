import { parseEnv } from "node:util";
import { ServiceException } from "@/shared/model/service.exception.model";
import { CryptoUtils } from "./crypto.utils";

/** Parsed text comes back sorted by name, as `parseEnv` returns it. */
export type EnvVariables = Record<string, string>;

/** A shell identifier: what every process can read as an environment variable. */
const NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;
const PLAIN_VALUE = /^[^\s'"`#\\]+$/;

/**
 * dotenv as `node:util` `parseEnv` reads it: quoted values may span lines, `$` and `=` are plain text, nothing is
 * expanded. Stored as a map, so comments are not kept.
 */
export const EnvVarUtils = {
    /** Refuses a line `parseEnv` would skip or misread, naming its number, so no line is lost. */
    parse(text: string): EnvVariables {
        const unread = unreadLines(text);
        if (unread.length > 0) throw new ServiceException(unread.join(" "));
        return assertStorable({ ...parseEnv(text) } as EnvVariables);
    },

    serialize(variables: EnvVariables): string {
        return Object.entries(variables)
            .map(([name, value]) => {
                const quoted = quote(value);
                if (quoted === undefined) throw new ServiceException(unwritable(name));
                return `${name}=${quoted}`;
            })
            .join("\n");
    },

    problem(name: string, value: string): string | undefined {
        if (!NAME.test(name))
            return `${JSON.stringify(name)} is not a valid variable name. Use letters, digits and underscores, starting with a letter or underscore.`;
        if (value.includes("\0")) return `${name} contains a NUL character, which a variable cannot hold.`;
        if (quote(value) === undefined) return unwritable(name);
        return undefined;
    },

    encrypt(variables: EnvVariables): string {
        return CryptoUtils.encrypt(JSON.stringify(assertStorable(variables)));
    },

    /** A value sets a name, `null` removes it. */
    withChanges(variables: EnvVariables, changes: Record<string, string | null>): EnvVariables {
        const next = { ...variables };
        for (const [name, value] of Object.entries(changes)) {
            if (value === null) delete next[name];
            else next[name] = value;
        }
        return next;
    },
    decrypt(encrypted: string | null | undefined): EnvVariables {
        return encrypted ? (JSON.parse(CryptoUtils.decrypt(encrypted)) as EnvVariables) : {};
    },
};

function assertStorable(variables: EnvVariables) {
    for (const [name, value] of Object.entries(variables)) {
        const problem = EnvVarUtils.problem(name, value);
        if (problem) throw new ServiceException(problem);
    }
    return variables;
}

/** What Node's dotenv parser trims between entries. */
function skipBlank(text: string, index: number) {
    while (index < text.length && " \t\n".includes(text[index])) index++;
    return index;
}

function lineEnd(text: string, from: number) {
    const end = text.indexOf("\n", from);
    return end === -1 ? text.length : end;
}

/** A quoted value runs to its closing quote, on any line. */
function valueEnd(text: string, start: number) {
    const closing = "'\"`".includes(text[start]) ? text.indexOf(text[start], start + 1) : -1;
    return lineEnd(text, closing === -1 ? start : closing + 1);
}

/** Adds a problem when `parseEnv` would skip or misread the line. */
function readEntry(text: string, index: number, problems: string[]): number {
    const lineNumber = () => text.slice(0, index).split("\n").length;
    if (text[index] === "\n" || text[index] === "#") return lineEnd(text, index) + 1;
    const end = lineEnd(text, index);
    const equal = text.indexOf("=", index);
    if (equal === -1 || equal > end) {
        const line = text.slice(index, end).trim();
        if (line && !line.startsWith("#"))
            problems.push(`Line ${lineNumber()} has no "=". Write each variable as NAME=value.`);
        return skipBlank(text, end + 1);
    }
    if (equal + 1 >= text.length || text[equal + 1] === "\n") return equal + 1;
    const name = text.slice(index, equal).trim();
    const valueStart = skipBlank(text, equal + 1);
    if (!name) {
        problems.push(`Line ${lineNumber()} has no variable name before "=".`);
        return skipBlank(text, lineEnd(text, valueStart) + 1);
    }
    if (valueStart < text.length && text.slice(equal + 1, valueStart).includes("\n"))
        problems.push(
            `Line ${lineNumber()}: ${name} has only spaces after "=", so the next line would become its value. Remove the spaces, or write ${name}="" for an empty value.`,
        );
    return skipBlank(text, valueEnd(text, valueStart) + 1);
}

/** The text is walked the way Node's dotenv parser walks it, so a line inside a quoted value is never reported. */
function unreadLines(input: string): string[] {
    // parseEnv drops every carriage return first; line numbers still count line feeds.
    const text = input.replaceAll("\r", "");
    const problems: string[] = [];
    for (let index = skipBlank(text, 0); index < text.length; ) index = readEntry(text, index, problems);
    return problems;
}

/** The shortest quoting `parseEnv` reads back unchanged; undefined when no quoting can. */
function quote(value: string): string | undefined {
    if (value === "" || PLAIN_VALUE.test(value)) return value;
    // parseEnv drops every carriage return, so no quoting keeps one.
    if (value.includes("\r")) return undefined;
    // Single quotes and backticks are literal; double quotes turn `\n` into a line break.
    if (!value.includes("'")) return `'${value}'`;
    if (!value.includes('"') && !value.includes("\\n")) return `"${value}"`;
    if (!value.includes("`")) return `\`${value}\``;
    // Unquoted text is read as is up to a comment or the line's end, minus surrounding whitespace.
    return /^\s|\s$|^['"`]|[#\n]/.test(value) ? undefined : value;
}

function unwritable(name: string) {
    return `${name} cannot be written as variables text. Remove its carriage returns, or one kind of quote from it.`;
}

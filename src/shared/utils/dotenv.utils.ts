/** One variable of a dotenv text, in the order the text gives it. */
export type DotenvEntry = { name: string; value: string };

const PLAIN_VALUE = /^[^\s'"`#\\]+$/;

/**
 * Reads dotenv text the way `node:util` `parseEnv` reads it, which is how the server stores it: quoted values may span
 * lines, double quotes turn `\n` into a line break, an unquoted value ends at `#`, and a later line for a name wins.
 * The browser has no `parseEnv`, so the dashboard reads with this.
 */
export function parseDotenv(input: string): DotenvEntry[] {
    // parseEnv trims the text's end, which an unclosed quote's value otherwise keeps.
    const text = input.replaceAll("\r", "").replace(/[ \t\n]+$/, "");
    const entries = new Map<string, string>();
    let index = 0;
    while (index < text.length) {
        const end = lineEnd(text, index);
        const equal = text.indexOf("=", index);
        if (equal === -1 || equal > end) {
            index = end + 1;
            continue;
        }
        const name = blankTrimmed(blankTrimmed(text.slice(index, equal)).replace(/^export /, ""));
        // Without a name, parseEnv drops only the `=` and reads on from there, on the same line.
        if (!name) {
            index = equal + 1;
            continue;
        }
        const value = readValue(text, equal + 1);
        if (name && !name.startsWith("#")) entries.set(name, value.value);
        index = value.nextIndex;
    }
    return [...entries].map(([name, value]) => ({ name, value }));
}

function lineEnd(text: string, from: number) {
    const end = text.indexOf("\n", from);
    return end === -1 ? text.length : end;
}

/** Without the spaces and tabs around it: parseEnv trims only those, keeping other whitespace such as U+00A0. */
function blankTrimmed(text: string) {
    return text.replace(/^[ \t]+|[ \t]+$/g, "");
}

function readValue(text: string, start: number): { value: string; nextIndex: number } {
    if (start >= text.length || text[start] === "\n") return { value: "", nextIndex: start + 1 };
    // Past a space or tab, parseEnv skips line breaks too, so the value may start on a later line.
    let from = start;
    while (text[from] === " " || text[from] === "\t" || text[from] === "\n") from++;
    const quote = text[from];
    const end = lineEnd(text, from);
    const line = text.slice(from, end);
    if (quote === '"' || quote === "'" || quote === "`") {
        const closing = text.indexOf(quote, from + 1);
        if (closing !== -1) {
            const raw = text.slice(from + 1, closing);
            return {
                value: quote === '"' ? raw.replaceAll("\\n", "\n") : raw,
                nextIndex: lineEnd(text, closing + 1) + 1,
            };
        }
        // An unclosed quote is part of the value, and so is the rest of its line, a # and spaces too.
        return { value: line, nextIndex: end + 1 };
    }
    const comment = line.indexOf("#");
    return { value: blankTrimmed(comment === -1 ? line : line.slice(0, comment)), nextIndex: end + 1 };
}

/** The shortest quoting `parseEnv` reads back unchanged; undefined when no quoting can. */
export function dotenvValue(value: string): string | undefined {
    if (value === "" || PLAIN_VALUE.test(value)) return value;
    // parseEnv drops every carriage return, so no quoting keeps one.
    if (value.includes("\r")) return undefined;
    // Single quotes and backticks are literal; double quotes turn `\n` into a line break.
    if (!value.includes("'")) return `'${value}'`;
    if (!value.includes('"') && !value.includes("\\n")) return `"${value}"`;
    if (!value.includes("`")) return `\`${value}\``;
    // Unquoted text is read as is up to a comment or the line's end, minus surrounding whitespace.
    return /^[ \t]|[ \t]$|^['"`]|[#\n]/.test(value) ? undefined : value;
}

/**
 * Written for a value no quoting keeps. The server refuses a value holding it (`EnvVarUtils.problem`), so the text is
 * never saved with the value cut short.
 */
export const UNKEPT_VALUE = "\0";

/** Entries as dotenv text, one line each. */
export function serializeDotenv(entries: DotenvEntry[]): string {
    return entries
        .filter(({ name }) => name.trim())
        .map(({ name, value }) => `${name.trim()}=${dotenvValue(value) ?? UNKEPT_VALUE}`)
        .join("\n");
}

/** Sets each entry in the text, replacing a variable of the same name, and adds the rest at its end. */
export function mergeDotenv(text: string, additions: DotenvEntry[]): string {
    const added = new Map(additions.map(({ name, value }) => [name, value]));
    const kept = parseDotenv(text).map((entry) =>
        added.has(entry.name) ? { name: entry.name, value: added.get(entry.name) ?? "" } : entry,
    );
    const present = new Set(kept.map(({ name }) => name));
    return serializeDotenv([...kept, ...additions.filter(({ name }) => !present.has(name))]);
}

/** One variable of a dotenv text, in the order the text gives it. */
export type DotenvEntry = { name: string; value: string };

const PLAIN_VALUE = /^[^\s'"`#\\]+$/;

/**
 * Reads dotenv text the way `node:util` `parseEnv` reads it, which is how the server stores it: quoted values may span
 * lines, double quotes turn `\n` into a line break, an unquoted value ends at `#`, and a later line for a name wins.
 * The browser has no `parseEnv`, so the dashboard reads with this.
 */
export function parseDotenv(input: string): DotenvEntry[] {
    const text = input.replaceAll("\r", "");
    const entries = new Map<string, string>();
    let index = 0;
    while (index < text.length) {
        const end = lineEnd(text, index);
        const equal = text.indexOf("=", index);
        if (equal === -1 || equal > end) {
            index = end + 1;
            continue;
        }
        const name = text
            .slice(index, equal)
            .trim()
            .replace(/^export\s+/, "");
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

function readValue(text: string, start: number): { value: string; nextIndex: number } {
    let from = start;
    while (text[from] === " " || text[from] === "\t") from++;
    const quote = text[from];
    if (quote === '"' || quote === "'" || quote === "`") {
        const closing = text.indexOf(quote, from + 1);
        if (closing !== -1) {
            const raw = text.slice(from + 1, closing);
            return {
                value: quote === '"' ? raw.replaceAll("\\n", "\n") : raw,
                nextIndex: lineEnd(text, closing + 1) + 1,
            };
        }
    }
    const end = lineEnd(text, from);
    const line = text.slice(from, end);
    const comment = line.indexOf("#");
    return { value: (comment === -1 ? line : line.slice(0, comment)).trim(), nextIndex: end + 1 };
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
    return /^\s|\s$|^['"`]|[#\n]/.test(value) ? undefined : value;
}

/**
 * Entries as dotenv text, one line each. A value no quoting keeps is written in double quotes, so the save names the
 * problem instead of the text losing it.
 */
export function serializeDotenv(entries: DotenvEntry[]): string {
    return entries
        .filter(({ name }) => name.trim())
        .map(({ name, value }) => `${name.trim()}=${dotenvValue(value) ?? `"${value}"`}`)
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

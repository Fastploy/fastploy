/** Each variable's text in a dotenv file by name: its line, with the lines after it until the next assignment. */
function assignments(text: string): Map<string, string> {
    const blocks = new Map<string, string>();
    let current: string | undefined;
    for (const line of text.split(/\r?\n/)) {
        const name = /^\s*(?:export\s+)?([A-Za-z_][\w.-]*)\s*=/.exec(line)?.[1];
        // A line inside a quoted multi-line value that looks like NAME= starts a new variable here; the editor's own dotenv reader knows quotes.
        if (name) current = name;
        if (!current || (!name && (!line.trim() || line.trimStart().startsWith("#")))) continue;
        blocks.set(current, name ? line : `${blocks.get(current)}\n${line}`);
    }
    return blocks;
}

/** The names a save adds, removes or changes, as fastploy.yaml names variables (`env.NAME`). */
export function changedVariableFields(before: string, after: string): string[] {
    const old = assignments(before);
    const next = assignments(after);
    return [...new Set([...old.keys(), ...next.keys()])]
        .filter((name) => old.get(name) !== next.get(name))
        .map((name) => `env.${name}`);
}

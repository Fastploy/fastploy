type EnvironmentLine =
    | { kind: "assignment"; prefix: string; name: string }
    | { kind: "literal"; text: string }
    | { kind: "hidden" };

/** Quotes have no escapes in the dotenv format Fastploy reads: the next matching quote closes the value. */
function closingQuote(value: string, quote: string) {
    return value.includes(quote) ? null : quote;
}

function environmentLines(value: string): EnvironmentLine[] {
    let quote: string | null = null;
    return value.split(/\r?\n/).map((line): EnvironmentLine => {
        if (quote) {
            quote = closingQuote(line, quote);
            return { kind: "hidden" };
        }
        if (!line.trim() || line.trimStart().startsWith("#")) return { kind: "literal", text: line };
        const assignment = /^(\s*(?:export\s+)?([A-Za-z_][\w.-]*)\s*=)(.*)$/.exec(line);
        if (!assignment) return { kind: "hidden" };
        const content = assignment[3].trimStart();
        if (/^["'`]/.test(content)) quote = closingQuote(content.slice(1), content[0]);
        return { kind: "assignment", prefix: assignment[1], name: assignment[2] };
    });
}

export function parseEnvironmentVariableNames(value: string) {
    return environmentLines(value).flatMap((line) => (line.kind === "assignment" ? [line.name] : []));
}

export function lockedLineNumbers(value: string, names: string[]) {
    if (names.length === 0) return [];
    const locked = new Set(names);
    return environmentLines(value).flatMap((line, index) =>
        line.kind === "assignment" && locked.has(line.name) ? [index + 1] : [],
    );
}

export function maskEnvironmentFile(value: string) {
    return environmentLines(value)
        .map((line) => {
            if (line.kind === "literal") return line.text;
            return `${line.kind === "assignment" ? line.prefix : ""}••••••••`;
        })
        .join("\n");
}

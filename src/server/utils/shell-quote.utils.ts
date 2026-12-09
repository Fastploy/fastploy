/**
 * Single quotes, with each single quote ended, written in double quotes, and reopened. A shell hands any text without
 * NUL back unchanged.
 */
export function shellQuote(value: string) {
    return `'${value.replaceAll("'", `'"'"'`)}'`;
}

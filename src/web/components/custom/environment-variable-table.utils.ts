import { dotenvValue, UNKEPT_VALUE } from "@/shared/utils/dotenv.utils";

/** As a process reads environment variables, and as the server stores them. */
const VARIABLE_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;

/** What is wrong with each name, by its position: not a variable name, or one an earlier row already has. */
export function nameProblems(names: string[]): (string | undefined)[] {
    const seen = new Set<string>();
    return names.map((name) => {
        const trimmed = name.trim();
        if (!trimmed) return undefined;
        if (!VARIABLE_NAME.test(trimmed))
            return "Use letters, digits and underscores, starting with a letter or underscore.";
        if (seen.has(trimmed)) return "Another variable has this name; the last one wins.";
        seen.add(trimmed);
        return undefined;
    });
}

/** Why the value cannot be saved: no quoting in variables text keeps it, so saving would cut it short. */
export function valueProblem(value: string): string | undefined {
    if (value !== UNKEPT_VALUE && dotenvValue(value) !== undefined) return undefined;
    return "No quoting keeps this value: remove its carriage returns, or one kind of quote. It can't be saved as it is.";
}

import { automaticBuildReason } from "@/shared/utils/build-variables.utils";

const VARIABLE_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;

/** Why a typed name cannot be marked Used at build, or undefined when it can. */
export function buildVariableNameProblem(name: string, marked: string[]) {
    if (!VARIABLE_NAME.test(name)) return "Use letters, digits and underscores.";
    const reason = automaticBuildReason(name);
    if (reason) return `Builds read ${name} automatically (${reason}).`;
    return marked.includes(name) ? `${name} is already used at build.` : undefined;
}

/** How many names were marked or unmarked since the saved list: each is one change. */
export function changedBuildVariableNames(saved: readonly (string | undefined)[], names: readonly string[]) {
    const before = new Set(saved);
    const after = new Set<string | undefined>(names);
    return names.filter((name) => !before.has(name)).length + [...before].filter((name) => !after.has(name)).length;
}

import { automaticBuildReason } from "@/shared/utils/build-variables.utils";

const VARIABLE_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;

/** Why a typed name cannot be marked Used at build, or undefined when it can. */
export function buildVariableNameProblem(name: string, marked: string[]) {
    if (!VARIABLE_NAME.test(name)) return "Use letters, digits and underscores.";
    const reason = automaticBuildReason(name);
    if (reason) return `Builds read ${name} automatically (${reason}).`;
    return marked.includes(name) ? `${name} is already used at build.` : undefined;
}

/**
 * Prefixes of variables every build reads without being marked: frameworks write these into the code a build
 * produces, and the automatic build reads its own settings from them. Longer prefixes come first, so
 * `NEXT_PUBLIC_` names Next.js rather than `PUBLIC_`.
 */
const AUTOMATIC_PREFIXES: [prefix: string, reason: string][] = [
    ["NEXT_PUBLIC_", "Next.js"],
    ["NUXT_PUBLIC_", "Nuxt"],
    ["EXPO_PUBLIC_", "Expo"],
    ["REACT_APP_", "Create React App"],
    ["GATSBY_", "Gatsby"],
    ["VITE_", "Vite"],
    ["PUBLIC_", "Astro and SvelteKit"],
    ["RAILPACK_", "Automatic build setting"],
];

/** Why a build reads this variable without it being marked, such as "Next.js"; undefined when it must be marked. */
export function automaticBuildReason(name: string): string | undefined {
    return AUTOMATIC_PREFIXES.find(([prefix]) => name.startsWith(prefix))?.[1];
}

/** Whether the App's build reads this variable: it is marked Used at build, or the automatic rule picks it. */
export function isBuildVariable(name: string, buildVariableNames: readonly string[]): boolean {
    return buildVariableNames.includes(name) || automaticBuildReason(name) !== undefined;
}

/** A list of marked names as the App stores it: each name once, sorted, without names the rule already picks. */
export function normalizeBuildVariableNames(names: readonly string[]): string[] {
    return [...new Set(names)].filter((name) => automaticBuildReason(name) === undefined).sort();
}

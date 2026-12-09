import { posix } from "node:path";

/**
 * A pattern is a glob (`apps/web/**`) or a plain folder or file. No patterns, or a push whose file list GitHub left
 * out, deploys.
 */
export function matchesWatchPaths(patterns: string[], changedPaths: Iterable<string>): boolean {
    const cleaned = patterns.map((pattern) => pattern.trim().replace(/^\.\//, "").replace(/\/$/, "")).filter(Boolean);
    const paths = [...changedPaths];
    if (cleaned.length === 0 || paths.length === 0) return true;
    return paths.some((path) =>
        cleaned.some((pattern) =>
            /[*?[\]{}]/.test(pattern)
                ? posix.matchesGlob(path, pattern)
                : path === pattern || path.startsWith(`${pattern}/`),
        ),
    );
}

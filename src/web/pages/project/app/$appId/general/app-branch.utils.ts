/** The App's own branch first, so it shows while the repository's list loads or when it cannot be read. */
export function branchNames(current: string, listed: readonly string[] | undefined) {
    const names = listed ?? [];
    return !current || names.includes(current) ? [...names] : [current, ...names];
}

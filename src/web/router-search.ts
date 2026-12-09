/**
 * Search parameters as plain strings, the way `URLSearchParams` reads and writes them: a parameter named once is a
 * string, one named more than once (a list's filter, say) keeps every value in order.
 */
export function parseSearch(search: string): Record<string, string | string[]> {
    const parsed: Record<string, string | string[]> = {};
    for (const [name, value] of new URLSearchParams(search)) {
        const seen = parsed[name];
        parsed[name] = seen === undefined ? value : [...(Array.isArray(seen) ? seen : [seen]), value];
    }
    return parsed;
}

export function stringifySearch(search: Record<string, unknown>): string {
    const params = new URLSearchParams();
    for (const [name, value] of Object.entries(search))
        for (const item of Array.isArray(value) ? value : [value])
            if (item !== undefined && item !== null) params.append(name, String(item));
    const query = params.toString();
    return query ? `?${query}` : "";
}

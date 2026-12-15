type DomainOption = { name: string; status: "PENDING" | "VERIFIED" };

/** The Organization's domain a hostname is below, the most specific one when domains nest. */
export function domainOf<T extends { name: string }>(hostname: string, domains: T[]): T | undefined {
    return domains
        .filter(({ name }) => hostname === name || hostname.endsWith(`.${name}`))
        .sort((a, b) => b.name.length - a.name.length)[0];
}

/**
 * Hostnames below the verified domains that complete what is typed: `shop` and `shop.ex` offer `shop.example.com`,
 * `shop.api.` offers `shop.api.example.com`, and `exa` the domain itself. A hostname already below a domain completes
 * nothing further.
 */
export function hostnameSuggestions(typed: string, domains: DomainOption[]): string[] {
    const value = typed.trim().toLowerCase();
    if (!value) return [];
    const verified = domains.filter(({ status }) => status === "VERIFIED");
    if (domainOf(value, verified)) return [];
    // Each way to read it as a name below a domain whose start is typed after the dot.
    const dots = [...value.matchAll(/\./g)].map(({ index }) => index);
    const splits = dots.length ? dots.map((dot) => [value.slice(0, dot), value.slice(dot + 1)]) : [[value, ""]];
    const suggestions = new Set<string>();
    for (const { name } of verified) {
        if (name.startsWith(value)) suggestions.add(name);
        for (const [below, start = ""] of splits)
            if (below && name.startsWith(start)) suggestions.add(`${below}.${name}`);
    }
    return [...suggestions];
}

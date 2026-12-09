/** The name itself, or a wildcard one label above it. */
export function covers(names: readonly string[], hostname: string): boolean {
    const dot = hostname.indexOf(".");
    return names.includes(hostname) || (dot > 0 && names.includes(`*${hostname.slice(dot)}`));
}

/** The Domain itself or one label below it. */
export function coveredByDomainCertificate(hostname: string, domainName: string): boolean {
    if (hostname === domainName) return true;
    const label = hostname.slice(0, -(domainName.length + 1));
    return hostname.endsWith(`.${domainName}`) && label.length > 0 && !label.includes(".");
}

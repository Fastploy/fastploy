export function getPublicOrigin(requestUrl: string): string {
    return configuredPublicOrigin() ?? new URL(requestUrl).origin;
}

export function configuredPublicOrigin(): string | undefined {
    const configuredUrl = process.env.PUBLIC_URL?.trim();
    return configuredUrl ? new URL(configuredUrl).origin : undefined;
}

/** For places that cannot fall back to the request's own host. */
export function requiredPublicOrigin(): string {
    const origin = configuredPublicOrigin();
    if (!origin) throw new Error("PUBLIC_URL is not configured.");
    return origin;
}

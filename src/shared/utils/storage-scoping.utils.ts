/**
 * How a bucket scopes a credential to one prefix:
 * - `R2`: signed locally from a parent key, Fastploy's storage's or a customer R2 key's;
 * - `STS`: a session policy on a temporary credential, Amazon S3's `GetFederationToken`, or `AssumeRole` when the
 * connection names a role (as MinIO does);
 * - `KEY`: the bucket's own key, which reaches the whole bucket. It goes only to the registry and to production
 * databases' WAL streams and Backup runs, never to a preview or another non-production Environment, whose Backup
 * schedules cannot use such a bucket.
 */
export type StorageScoping = "R2" | "STS" | "KEY";

const R2_ACCOUNT = /^([0-9a-f]{32})(?:\.(?:eu|fedramp))?\.r2\.cloudflarestorage\.com$/;
const AWS_HOST = /(^|\.)amazonaws\.com(\.cn)?$/;

/** The endpoint as a URL; Storage Connections may be saved without a scheme. */
export function endpointUrl(endpoint: string): URL {
    return new URL(endpoint.includes("://") ? endpoint : `https://${endpoint}`);
}

/** The Cloudflare account of an R2 endpoint, or nothing for any other storage. */
export function r2AccountOf(endpoint: string): string | undefined {
    return R2_ACCOUNT.exec(endpointUrl(endpoint).hostname)?.[1];
}

export const isAmazonS3 = (endpoint: string) => AWS_HOST.test(endpointUrl(endpoint).hostname);

/** How an Organization's own bucket can scope a credential; Fastploy's storage is always `R2`. */
export function scopingOf(connection: { endpoint: string; roleArn: string | null }): StorageScoping {
    if (r2AccountOf(connection.endpoint)) return "R2";
    if (connection.roleArn || isAmazonS3(connection.endpoint)) return "STS";
    return "KEY";
}

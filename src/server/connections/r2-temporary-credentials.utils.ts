import { createHash, createHmac } from "node:crypto";

export type R2Action =
    | "HeadBucket"
    | "HeadObject"
    | "GetObject"
    | "GetBucketLocation"
    | "ListObjectsV1"
    | "ListObjectsV2"
    | "ListMultipartUploads"
    | "ListParts"
    | "PutObject"
    | "DeleteObject"
    | "DeleteObjects"
    | "CopyObject"
    | "CreateMultipartUpload"
    | "UploadPart"
    | "UploadPartCopy"
    | "AbortMultipartUpload"
    | "CompleteMultipartUpload";

export type R2ParentKey = { accountId: string; endpoint: string; accessKeyId: string; secretAccessKey: string };

type R2TemporaryCredentials = {
    accessKeyId: string;
    secretAccessKey: string;
    sessionToken: string;
    expiresAt: Date;
};

const base64url = (value: string | Buffer) => Buffer.from(value).toString("base64url");

/**
 * Signed locally with the parent key as Cloudflare documents: an HS256 JWT issued by the parent access key, its SHA-256
 * as the secret, `base64("jwt/" + jwt)` as the session token. Only local signing can limit the operations, which keeps
 * a Server from deleting backups.
 */
export function mintR2Credentials(
    parent: R2ParentKey,
    request: { bucket: string; actions: R2Action[]; prefixes: string[]; ttlSeconds: number },
    now = Date.now(),
): R2TemporaryCredentials {
    const issuedAt = Math.floor(now / 1000);
    const expiresAt = issuedAt + request.ttlSeconds;
    const header = base64url(JSON.stringify({ alg: "HS256", typ: "JWT" }));
    const payload = base64url(
        JSON.stringify({
            bucket: request.bucket,
            // R2 refuses a token that names both a scope and actions; the actions alone define what it may do.
            actions: request.actions,
            paths: { prefixPaths: request.prefixes, objectPaths: [] },
            sub: parent.accountId,
            iss: parent.accessKeyId,
            aud: new URL(parent.endpoint).host,
            iat: issuedAt,
            exp: expiresAt,
        }),
    );
    const signature = createHmac("sha256", parent.secretAccessKey).update(`${header}.${payload}`).digest();
    const jwt = `${header}.${payload}.${base64url(signature)}`;
    return {
        accessKeyId: parent.accessKeyId,
        secretAccessKey: createHash("sha256").update(jwt).digest("hex"),
        sessionToken: Buffer.from(`jwt/${jwt}`).toString("base64"),
        expiresAt: new Date(expiresAt * 1000),
    };
}

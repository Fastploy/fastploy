import { randomUUID } from "node:crypto";
import { Agent as HttpAgent } from "node:http";
import { Agent as HttpsAgent } from "node:https";
import { DeleteObjectCommand, ListObjectsV2Command, PutObjectCommand, S3Client } from "@aws-sdk/client-s3";
import type { ObjectStorageCredentials as ObjectStorageConnection } from "@/server/connections/object-storage-connection.service";
import { publicAddressLookup } from "@/server/utils/outbound-hostname.utils";
import { ServiceException } from "@/shared/model/service.exception.model";

// The control plane connects to customer endpoints only at addresses `publicAddressLookup` checked. A save
// waits for the test, so an endpoint that never answers fails within seconds instead of hanging.
export const customerStorageRequestHandler = {
    httpAgent: new HttpAgent({ lookup: publicAddressLookup }),
    httpsAgent: new HttpsAgent({ lookup: publicAddressLookup }),
    connectionTimeout: 5_000,
    requestTimeout: 15_000,
};

function getS3Client(storageConnection: ObjectStorageConnection) {
    return new S3Client({
        region: storageConnection.region,
        credentials: {
            accessKeyId: storageConnection.accessKeyId,
            secretAccessKey: storageConnection.secretKey,
        },
        endpoint: /^https?:\/\//.test(storageConnection.endpoint)
            ? storageConnection.endpoint
            : `https://${storageConnection.endpoint}`,
        forcePathStyle: storageConnection.usePathStyle,
        requestHandler: customerStorageRequestHandler,
        maxAttempts: 2,
    });
}

type Access = "read" | "write" | "delete";

type StorageError = Error & {
    code?: string;
    Code?: string;
    BucketRegion?: string;
    Region?: string;
    $metadata?: { httpStatusCode?: number };
    $response?: { headers?: Record<string, string | undefined> };
};

class S3Service {
    /**
     * As Backups will. Throws in words that name the fix: the bucket, a key, the region, the endpoint or a missing
     * permission.
     */
    async testConnection(storageConnection: ObjectStorageConnection): Promise<void> {
        const client = getS3Client(storageConnection);
        const Bucket = storageConnection.bucketName;
        const Key = `.fastploy-connection-test-${randomUUID()}`;
        const steps: [Access, () => Promise<unknown>][] = [
            ["read", () => client.send(new ListObjectsV2Command({ Bucket, MaxKeys: 1 }))],
            ["write", () => client.send(new PutObjectCommand({ Bucket, Key, Body: "Fastploy connection test" }))],
            ["delete", () => client.send(new DeleteObjectCommand({ Bucket, Key }))],
        ];
        for (const [access, step] of steps) {
            try {
                await step();
            } catch (error) {
                throw new ServiceException(storageProblem(error as StorageError, storageConnection, access));
            }
        }
    }
}

const networkProblems: Record<string, (endpoint: string) => string> = {
    ENOTFOUND: (endpoint) => `${endpoint} does not resolve. Check the endpoint.`,
    EAI_AGAIN: (endpoint) => `${endpoint} does not resolve. Check the endpoint.`,
    ECONNREFUSED: (endpoint) => `${endpoint} refused the connection. Check the endpoint and its port.`,
    ETIMEDOUT: (endpoint) => `${endpoint} did not answer. Check the endpoint and that the internet can reach it.`,
    TimeoutError: (endpoint) => `${endpoint} did not answer. Check the endpoint and that the internet can reach it.`,
};

type Problem = {
    matches: (error: StorageError, code: string) => boolean;
    message: (connection: ObjectStorageConnection, access: Access, error: StorageError) => string;
};

/** R2 answers NotEntitled, to the API and to S3 requests, on an account that has not subscribed to it. */
export const R2_NOT_ENABLED =
    "R2 is not enabled on this Cloudflare account. In the Cloudflare dashboard, open R2 Object Storage and subscribe to R2 (its free tier includes 10 GB), then try again.";

/** In the order checked. */
const answerProblems: Problem[] = [
    { matches: (_, code) => code === "NotEntitled", message: () => R2_NOT_ENABLED },
    {
        matches: (error, code) => code === "NoSuchBucket" || error.$metadata?.httpStatusCode === 404,
        message: ({ bucketName, endpoint }) =>
            `There is no bucket named ${bucketName} at ${endpoint}. Create it, or check its name.`,
    },
    {
        matches: (_, code) => code === "InvalidAccessKeyId",
        message: () => "The storage does not know this access key. Check the access key.",
    },
    {
        matches: (_, code) => code === "SignatureDoesNotMatch",
        message: () => "The secret key does not match the access key. Check the secret key.",
    },
    {
        matches: (error, code) =>
            !!bucketRegion(error) || code === "AuthorizationHeaderMalformed" || code === "PermanentRedirect",
        message: ({ bucketName }, _, error) => {
            const region = bucketRegion(error);
            return `${bucketName} is in another region${region ? `, ${region}` : ""}. Set the region to it.`;
        },
    },
    {
        matches: (error, code) => code === "AccessDenied" || error.$metadata?.httpStatusCode === 403,
        message: ({ bucketName }, access) =>
            `The key cannot ${access} files in ${bucketName}. Give it read, write and delete access to the bucket.`,
    },
];

function storageProblem(error: StorageError, connection: ObjectStorageConnection, access: Access): string {
    // Fastploy's own refusals, such as an endpoint on a private address, already say what to do.
    if (error instanceof ServiceException) return error.message;
    const network = networkProblem(error, connection.endpoint);
    if (network) return network;
    const code = error.Code ?? error.name ?? error.code ?? "";
    const answer = answerProblems.find(({ matches }) => matches(error, code));
    if (answer) return answer.message(connection, access, error);
    console.warn("[Storage] Connection test failed", code, error.message);
    return `The storage refused the test with ${code || "an error"}. Check the endpoint, bucket and keys.`;
}

function networkProblem(error: StorageError, endpoint: string): string | undefined {
    const problem = networkProblems[error.code ?? ""] ?? networkProblems[error.name];
    if (problem) return problem(endpoint);
    if (/CERT|SELF_SIGNED|UNABLE_TO_VERIFY/.test(error.code ?? ""))
        return `${endpoint} has no valid HTTPS certificate. Check the endpoint.`;
    return undefined;
}

function bucketRegion(error: StorageError) {
    const region = error.BucketRegion ?? error.Region ?? error.$response?.headers?.["x-amz-bucket-region"];
    return region || undefined;
}

const s3Service = new S3Service();
export default s3Service;

const mocks = vi.hoisted(() => ({ s3Client: vi.fn(), send: vi.fn() }));

vi.mock("@aws-sdk/client-s3", async (importOriginal) => ({
    ...(await importOriginal<typeof import("@aws-sdk/client-s3")>()),
    S3Client: class {
        constructor(options: unknown) {
            mocks.s3Client(options);
        }
        send = mocks.send;
    },
}));

import { Agent as HttpAgent } from "node:http";
import { Agent as HttpsAgent } from "node:https";
import { DeleteObjectCommand, ListObjectsV2Command, PutObjectCommand } from "@aws-sdk/client-s3";
import { publicAddressLookup } from "@/server/utils/outbound-hostname.utils";
import { ServiceException } from "@/shared/model/service.exception.model";
import s3Service from "./aws-s3.service";

const connection = (endpoint: string, usePathStyle: boolean) =>
    ({
        accessKeyId: "access",
        bucketName: "backups",
        endpoint,
        region: "auto",
        secretKey: "secret",
        usePathStyle,
    }) as never;

describe("S3Service.testConnection", () => {
    beforeEach(() => vi.clearAllMocks());

    it("lists, writes and deletes one file, as Backups will, over path-style requests for R2 and MinIO", async () => {
        mocks.send.mockResolvedValue({ $metadata: { httpStatusCode: 200 } });

        await expect(
            s3Service.testConnection(connection("http://storage.internal:9000", true)),
        ).resolves.toBeUndefined();
        expect(mocks.s3Client).toHaveBeenCalledWith(
            expect.objectContaining({ endpoint: "http://storage.internal:9000", forcePathStyle: true, maxAttempts: 2 }),
        );
        const [list, put, remove] = mocks.send.mock.calls.map(([command]) => command);
        expect(list).toBeInstanceOf(ListObjectsV2Command);
        expect(list.input).toEqual({ Bucket: "backups", MaxKeys: 1 });
        expect(put).toBeInstanceOf(PutObjectCommand);
        expect(put.input.Key).toMatch(/^\.fastploy-connection-test-/);
        expect(remove).toBeInstanceOf(DeleteObjectCommand);
        expect(remove.input).toEqual({ Bucket: "backups", Key: put.input.Key });
    });

    it("adds https to a bare endpoint", async () => {
        mocks.send.mockResolvedValue({ $metadata: { httpStatusCode: 200 } });

        await s3Service.testConnection(connection("storage.example.com", false));
        expect(mocks.s3Client).toHaveBeenCalledWith(
            expect.objectContaining({ endpoint: "https://storage.example.com", forcePathStyle: false }),
        );
    });

    it("connects over HTTP and HTTPS only to addresses the public lookup checked", async () => {
        mocks.send.mockResolvedValue({ $metadata: { httpStatusCode: 200 } });

        await s3Service.testConnection(connection("storage.example.com", false));
        const { requestHandler } = mocks.s3Client.mock.calls[0][0];
        expect(requestHandler.httpAgent).toBeInstanceOf(HttpAgent);
        expect(requestHandler.httpsAgent).toBeInstanceOf(HttpsAgent);
        expect(requestHandler.httpAgent.options.lookup).toBe(publicAddressLookup);
        expect(requestHandler.httpsAgent.options.lookup).toBe(publicAddressLookup);
        // A save waits for the test, so an endpoint that never answers fails within seconds.
        expect(requestHandler).toMatchObject({ connectionTimeout: 5_000, requestTimeout: 15_000 });
    });

    const failure = (name: string, extra: Record<string, unknown> = {}) =>
        Object.assign(new Error(name), { name, ...extra });

    it.each([
        [
            failure("NoSuchBucket"),
            "There is no bucket named backups at storage.example.com. Create it, or check its name.",
        ],
        [failure("InvalidAccessKeyId"), "The storage does not know this access key. Check the access key."],
        [
            failure("NotEntitled", { $metadata: { httpStatusCode: 403 } }),
            "R2 is not enabled on this Cloudflare account. In the Cloudflare dashboard, open R2 Object Storage and subscribe to R2 (its free tier includes 10 GB), then try again.",
        ],
        [failure("SignatureDoesNotMatch"), "The secret key does not match the access key. Check the secret key."],
        [
            failure("PermanentRedirect", { BucketRegion: "eu-central-1" }),
            "backups is in another region, eu-central-1. Set the region to it.",
        ],
        [failure("AuthorizationHeaderMalformed"), "backups is in another region. Set the region to it."],
        [failure("Error", { code: "ENOTFOUND" }), "storage.example.com does not resolve. Check the endpoint."],
        [
            failure("TimeoutError"),
            "storage.example.com did not answer. Check the endpoint and that the internet can reach it.",
        ],
        [
            failure("Error", { code: "DEPTH_ZERO_SELF_SIGNED_CERT" }),
            "storage.example.com has no valid HTTPS certificate. Check the endpoint.",
        ],
        [
            new ServiceException("storage.example.com is not a public internet address."),
            "storage.example.com is not a public internet address.",
        ],
    ])("names the fix when the storage answers %o", async (error, message) => {
        mocks.send.mockRejectedValue(error);
        await expect(s3Service.testConnection(connection("storage.example.com", false))).rejects.toThrow(
            new ServiceException(message),
        );
    });

    it("says which access a key lacks when it can read but not write", async () => {
        mocks.send
            .mockResolvedValueOnce({})
            .mockRejectedValueOnce(failure("AccessDenied", { $metadata: { httpStatusCode: 403 } }));
        await expect(s3Service.testConnection(connection("storage.example.com", false))).rejects.toThrow(
            "The key cannot write files in backups. Give it read, write and delete access to the bucket.",
        );
        expect(mocks.send).toHaveBeenCalledTimes(2);
    });

    it("passes on an answer it has no words for, with its code", async () => {
        vi.spyOn(console, "warn").mockImplementation(() => undefined);
        mocks.send.mockRejectedValue(failure("SlowDown"));
        await expect(s3Service.testConnection(connection("storage.example.com", false))).rejects.toThrow(
            "The storage refused the test with SlowDown. Check the endpoint, bucket and keys.",
        );
    });
});

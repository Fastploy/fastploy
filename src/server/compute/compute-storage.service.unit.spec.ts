const mocks = vi.hoisted(() => ({
    findConnection: vi.fn(),
    setting: vi.fn(),
    send: vi.fn(),
    stsConfig: vi.fn(),
    s3Send: vi.fn(),
    s3Config: vi.fn(),
}));
vi.mock("@aws-sdk/client-sts", () => ({
    STSClient: class {
        constructor(config: unknown) {
            mocks.stsConfig(config);
        }
        send = mocks.send;
    },
    AssumeRoleCommand: class {
        readonly kind = "AssumeRole";
        constructor(readonly input: unknown) {}
    },
    GetFederationTokenCommand: class {
        readonly kind = "GetFederationToken";
        constructor(readonly input: unknown) {}
    },
}));
vi.mock("@aws-sdk/client-s3", () => ({
    S3Client: class {
        constructor(config: unknown) {
            mocks.s3Config(config);
        }
        send = mocks.s3Send;
    },
    ListObjectsV2Command: class {
        constructor(readonly input: unknown) {}
    },
}));
vi.mock("../adapters/db.client", () => ({
    default: { client: { objectStorageConnection: { findFirst: mocks.findConnection } } },
}));
vi.mock("./compute-setting.service", () => ({ default: { getString: mocks.setting } }));
vi.mock("../utils/crypto.utils", () => ({ CryptoUtils: { decrypt: (value: string) => `plain:${value}` } }));

import { customerStorageRequestHandler } from "../connections/aws-s3.service";
import computeStorageService from "./compute-storage.service";

const NOW = Date.parse("2026-12-02T00:00:00Z");
const PREFIX = "organizations/org-1/computes/compute-1/registry/";

function r2Claims(sessionToken: string | undefined) {
    const jwt = Buffer.from(sessionToken ?? "", "base64")
        .toString()
        .replace(/^jwt\//, "");
    return JSON.parse(Buffer.from(jwt.split(".")[1] ?? "", "base64url").toString()) as Record<string, unknown>;
}

const connection = (overrides: object = {}) => ({
    id: "connection-1",
    bucketName: "customer-bucket",
    endpoint: "https://s3.eu-central-1.amazonaws.com",
    region: "eu-central-1",
    usePathStyle: false,
    roleArn: null,
    managed: false,
    encryptedAccessKeyId: "key",
    encryptedSecretKey: "secret",
    ...overrides,
});

function storageOf(overrides: object = {}) {
    const storage = computeStorageService.forConnection(connection(overrides));
    if (!storage) throw new Error("No storage.");
    return storage;
}

beforeEach(() => {
    vi.clearAllMocks();
    vi.stubEnv("FP_BACKUPS_R2_ACCOUNT_ID", "a".repeat(32));
    vi.stubEnv("FP_BACKUPS_R2_BUCKET", "fastploy-backups");
    vi.stubEnv("FP_BACKUPS_R2_ACCESS_KEY_ID", "platform-key");
    vi.stubEnv("FP_BACKUPS_R2_SECRET_ACCESS_KEY", "platform-secret");
    mocks.send.mockResolvedValue({
        Credentials: {
            AccessKeyId: "ASIA",
            SecretAccessKey: "temporary-secret",
            SessionToken: "token",
            Expiration: new Date(NOW + 36 * 3_600_000),
        },
    });
});
afterEach(() => vi.unstubAllEnvs());

describe("where a Compute's consumers write", () => {
    it("keeps images in the bucket the image storage setting names, else on Fastploy's storage", async () => {
        mocks.setting.mockResolvedValueOnce("connection-1");
        mocks.findConnection.mockResolvedValueOnce(connection());
        await expect(computeStorageService.forRegistry("compute-1", "org-1")).resolves.toMatchObject({
            connectionId: "connection-1",
            bucket: "customer-bucket",
            scoping: "STS",
            key: { accessKeyId: "plain:key", secretAccessKey: "plain:secret" },
        });
        expect(mocks.findConnection).toHaveBeenCalledWith({
            where: { id: "connection-1", organizationId: "org-1", managed: false, deletedAt: null },
        });
        mocks.setting.mockResolvedValueOnce("internal-registry-location");
        mocks.findConnection.mockResolvedValueOnce(null);
        await expect(computeStorageService.forRegistry("compute-1", "org-1")).resolves.toMatchObject({
            connectionId: null,
            bucket: "fastploy-backups",
            endpoint: `https://${"a".repeat(32)}.r2.cloudflarestorage.com`,
            scoping: "R2",
        });
        vi.stubEnv("FP_BACKUPS_R2_BUCKET", "");
        mocks.setting.mockResolvedValueOnce("");
        await expect(computeStorageService.forRegistry("compute-1", "org-1")).resolves.toBeUndefined();
    });

    it("keeps a database's WAL in its policy's connection, Fastploy Backups' being Fastploy's storage", () => {
        expect(computeStorageService.forConnection(connection({ managed: true }))).toMatchObject({
            connectionId: null,
            bucket: "fastploy-backups",
        });
        expect(storageOf({ endpoint: "storage.example.com" })).toMatchObject({
            endpoint: "https://storage.example.com",
            scoping: "KEY",
        });
    });
});

describe("minting", () => {
    it("signs an R2 credential for exactly the prefix and the consumer's actions, for 72 hours", async () => {
        const storage = computeStorageService.forConnection(connection({ managed: true }));
        if (!storage) throw new Error("No storage.");
        const credential = await computeStorageService.mint(storage, "WAL", "policy-1", PREFIX, NOW);
        expect(credential.accessKeyId).toBe("platform-key");
        expect(credential.expiresAt).toEqual(new Date(NOW + 72 * 3_600_000));
        const claims = r2Claims(credential.sessionToken);
        expect(claims).toMatchObject({
            bucket: "fastploy-backups",
            iss: "platform-key",
            paths: { prefixPaths: [PREFIX], objectPaths: [] },
        });
        expect(claims.actions).not.toContain("DeleteObject");
        expect(mocks.send).not.toHaveBeenCalled();

        const own = storageOf({ endpoint: `https://${"b".repeat(32)}.r2.cloudflarestorage.com`, region: "auto" });
        const registry = await computeStorageService.mint(own, "REGISTRY", "registry", PREFIX, NOW);
        expect(registry.accessKeyId).toBe("plain:key");
        expect(r2Claims(registry.sessionToken)).toMatchObject({ bucket: "customer-bucket", sub: "b".repeat(32) });
        expect(r2Claims(registry.sessionToken).actions).toContain("DeleteObject");
    });

    it.each(["BACKUP", "RESTORE"] as const)(
        "ends a %s run's credential with the run's deadline, 24 hours and 15 minutes, on R2 and Amazon S3 alike",
        async (consumer) => {
            const own = storageOf({ endpoint: `https://${"b".repeat(32)}.r2.cloudflarestorage.com`, region: "auto" });
            const r2 = await computeStorageService.mint(own, consumer, "run-1", PREFIX, NOW);
            expect(r2.expiresAt).toEqual(new Date(NOW + (24 * 3600 + 15 * 60) * 1_000));

            await computeStorageService.mint(storageOf(), consumer, "run-1", PREFIX);
            const [federation] = mocks.send.mock.lastCall as [{ kind: string; input: Record<string, unknown> }];
            expect(federation.input).toMatchObject({ DurationSeconds: 24 * 3600 + 15 * 60 });
        },
    );

    it("gets Amazon S3 a federation token with the session policy, and assumes a named role for 12 hours", async () => {
        const credential = await computeStorageService.mint(storageOf(), "WAL", "policy-1", PREFIX);
        expect(credential).toEqual({
            accessKeyId: "ASIA",
            secretAccessKey: "temporary-secret",
            sessionToken: "token",
            expiresAt: new Date(NOW + 36 * 3_600_000),
        });
        const [federation] = mocks.send.mock.lastCall as [{ kind: string; input: Record<string, unknown> }];
        expect(federation.kind).toBe("GetFederationToken");
        expect(federation.input).toMatchObject({ Name: "fastploy-wal-policy-1", DurationSeconds: 36 * 3600 });
        expect(JSON.parse(federation.input.Policy as string).Statement[0].Condition).toEqual({
            StringLike: { "s3:prefix": [`${PREFIX}*`] },
        });
        expect(mocks.stsConfig).toHaveBeenLastCalledWith(
            expect.objectContaining({ region: "eu-central-1", requestHandler: customerStorageRequestHandler }),
        );

        const minio = storageOf({
            endpoint: "http://203.0.113.9:9000",
            region: "auto",
            roleArn: "arn:minio:iam:::role/fastploy",
        });
        await computeStorageService.mint(minio, "REGISTRY", "registry", PREFIX);
        const [assumed] = mocks.send.mock.lastCall as [{ kind: string; input: Record<string, unknown> }];
        expect(assumed.kind).toBe("AssumeRole");
        expect(assumed.input).toMatchObject({
            RoleArn: "arn:minio:iam:::role/fastploy",
            RoleSessionName: "fastploy-registry-registry",
            DurationSeconds: 12 * 3600,
        });
        expect(mocks.stsConfig).toHaveBeenLastCalledWith(
            expect.objectContaining({ endpoint: "http://203.0.113.9:9000", region: "us-east-1" }),
        );
    });

    it("hands any other bucket its own key, and refuses an answer without a credential", async () => {
        await expect(
            computeStorageService.mint(storageOf({ endpoint: "https://storage.example.com" }), "WAL", "p", PREFIX),
        ).resolves.toEqual({ accessKeyId: "plain:key", secretAccessKey: "plain:secret" });
        mocks.send.mockResolvedValueOnce({});
        await expect(computeStorageService.mint(storageOf(), "WAL", "p", PREFIX)).rejects.toThrow(
            "The storage returned no credential.",
        );
    });
});

describe("checking a connection before it is saved", () => {
    const key = { accessKeyId: "AK", secretAccessKey: "SK" };
    const check = (overrides: object = {}) =>
        computeStorageService.checkScoping({ ...connection(), ...overrides }, key);

    it("mints one credential where STS scopes, and nothing elsewhere", async () => {
        await expect(check()).resolves.toBeUndefined();
        expect(mocks.send).toHaveBeenCalledOnce();
        mocks.send.mockClear();
        await check({ endpoint: "https://storage.example.com" });
        await check({ endpoint: `${"c".repeat(32)}.r2.cloudflarestorage.com` });
        expect(mocks.send).not.toHaveBeenCalled();
    });

    it("says what the key or the role lacks", async () => {
        mocks.send.mockRejectedValueOnce(Object.assign(new Error("not allowed"), { name: "AccessDenied" }));
        await expect(check()).rejects.toThrow(
            "The key cannot create federation tokens: give it sts:GetFederationToken. not allowed",
        );
        mocks.send.mockRejectedValueOnce(
            Object.assign(new Error("The requested DurationSeconds exceeds the MaxSessionDuration"), {
                name: "ValidationError",
            }),
        );
        await expect(check({ roleArn: "arn:aws:iam::1:role/r" })).rejects.toThrow(
            "arn:aws:iam::1:role/r lets a session last less than 12 hours.",
        );
        mocks.send.mockRejectedValueOnce(new Error("no trust"));
        await expect(check({ roleArn: "arn:aws:iam::1:role/r" })).rejects.toThrow(
            "The key cannot assume arn:aws:iam::1:role/r: no trust",
        );
    });
});

it("measures a prefix page by page with the control plane's key", async () => {
    mocks.s3Send
        .mockResolvedValueOnce({ Contents: [{ Size: 10 }, { Size: 5 }], IsTruncated: true, NextContinuationToken: "t" })
        .mockResolvedValueOnce({ Contents: [{}], IsTruncated: false });
    await expect(computeStorageService.measure(storageOf(), PREFIX)).resolves.toEqual({ bytes: 15, objects: 3 });
    const inputs = mocks.s3Send.mock.calls.map(([command]) => (command as { input: unknown }).input);
    expect(inputs).toEqual([
        { Bucket: "customer-bucket", Prefix: PREFIX, ContinuationToken: undefined },
        { Bucket: "customer-bucket", Prefix: PREFIX, ContinuationToken: "t" },
    ]);
    expect(mocks.s3Config).toHaveBeenCalledWith(
        expect.objectContaining({ requestHandler: customerStorageRequestHandler }),
    );
});

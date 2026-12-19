import { Prisma } from "@prisma/client";

const mocks = vi.hoisted(() => ({
    findFirst: vi.fn(),
    findFirstOrThrow: vi.fn(),
    create: vi.fn(),
    aggregate: vi.fn(),
    countNodes: vi.fn(),
    send: vi.fn(),
    organizations: vi.fn(),
    computes: vi.fn(),
    policies: vi.fn(),
    runs: vi.fn(),
    markDeleted: vi.fn(),
    usageRows: vi.fn(),
}));
vi.mock("@aws-sdk/client-s3", () => {
    const command = (name: string) =>
        class {
            name = name;
            constructor(public input: unknown) {}
        };
    return {
        S3Client: class {
            send = mocks.send;
        },
        ListObjectsV2Command: command("list"),
        DeleteObjectsCommand: command("delete"),
    };
});
vi.mock("../adapters/db.client", () => ({
    default: {
        client: {
            objectStorageConnection: {
                findFirst: mocks.findFirst,
                findFirstOrThrow: mocks.findFirstOrThrow,
                create: mocks.create,
            },
            backupArtifact: { aggregate: mocks.aggregate, updateMany: mocks.markDeleted },
            computeNode: { count: mocks.countNodes },
            computeStorageUsage: { findMany: mocks.usageRows },
            organization: { findMany: mocks.organizations },
            compute: { findMany: mocks.computes },
            backupPolicy: { findMany: mocks.policies },
            backupRun: { findMany: mocks.runs },
        },
    },
}));

import fastployBackupsService from "./fastploy-backups.service";

const configured = {
    FP_BACKUPS_R2_ACCOUNT_ID: "acc",
    FP_BACKUPS_R2_BUCKET: "fastploy-backups",
    FP_BACKUPS_R2_ACCESS_KEY_ID: "parent",
    FP_BACKUPS_R2_SECRET_ACCESS_KEY: "secret",
};

function claims(sessionToken: string) {
    const jwt = Buffer.from(sessionToken, "base64").toString().slice("jwt/".length);
    return JSON.parse(Buffer.from(jwt.split(".")[1], "base64url").toString());
}

beforeEach(() => {
    vi.clearAllMocks();
    for (const [name, value] of Object.entries(configured)) vi.stubEnv(name, value);
});
afterEach(() => vi.unstubAllEnvs());

it("is offered only when the whole platform key is configured", async () => {
    expect(fastployBackupsService.available()).toBe(true);
    vi.stubEnv("FP_BACKUPS_R2_SECRET_ACCESS_KEY", "");
    expect(fastployBackupsService.available()).toBe(false);
    await expect(fastployBackupsService.ensure("org-1")).resolves.toBeUndefined();
    expect(() =>
        fastployBackupsService.credentials({ organizationId: "o", policyId: "p", use: "read", ttlSeconds: 60 }),
    ).toThrow("Fastploy Backups is not available on this installation.");
});

it("gives each Organization one connection on the platform bucket, holding no key", async () => {
    mocks.findFirst.mockResolvedValueOnce({ id: "existing" });
    await expect(fastployBackupsService.ensure("org-1")).resolves.toEqual({ id: "existing" });
    expect(mocks.create).not.toHaveBeenCalled();

    mocks.findFirst.mockResolvedValueOnce(null);
    mocks.create.mockImplementationOnce(async ({ data }) => data);
    await expect(fastployBackupsService.ensure("org-1")).resolves.toMatchObject({
        organizationId: "org-1",
        name: "Fastploy Backups",
        managed: true,
        bucketName: "fastploy-backups",
        endpoint: "https://acc.r2.cloudflarestorage.com",
        encryptedAccessKeyId: "",
        encryptedSecretKey: "",
    });

    // Another request created it first.
    mocks.findFirst.mockResolvedValueOnce(null);
    mocks.create.mockRejectedValueOnce(
        new Prisma.PrismaClientKnownRequestError("unique", { code: "P2002", clientVersion: "7" }),
    );
    mocks.findFirstOrThrow.mockResolvedValueOnce({ id: "raced" });
    await expect(fastployBackupsService.ensure("org-1")).resolves.toEqual({ id: "raced" });
});

it("lets a backup add only its own run and restores read one policy's backups, and no job delete", () => {
    const access = (use: "write" | "read", runId?: string) =>
        claims(
            fastployBackupsService.credentials({
                organizationId: "org-1",
                policyId: "pol-1",
                runId,
                use,
                ttlSeconds: 90,
            }).sessionToken,
        );
    const write = access("write", "run-1");
    expect(write.paths.prefixPaths).toEqual(["organizations/org-1/backup-policies/pol-1/runs/run-1/"]);
    expect(write.actions).toContain("UploadPart");
    expect(write.actions).not.toContain("DeleteObject");
    expect(write.actions).not.toContain("DeleteObjects");
    expect(() => access("write")).toThrow("names the run it writes");
    const read = access("read");
    expect(read.paths.prefixPaths).toEqual(["organizations/org-1/backup-policies/pol-1/"]);
    expect(read.actions).toEqual(["HeadObject", "GetObject", "ListObjectsV2", "ListObjectsV1", "GetBucketLocation"]);
    // R2 refuses a credential that names a scope besides its actions.
    expect(read.scope).toBeUndefined();
});

it("measures kept backups on Fastploy Backups against 10 GB per connected Server", async () => {
    mocks.aggregate.mockResolvedValue({ _sum: { sizeBytes: BigInt(3 * 1024 ** 3) } });
    mocks.countNodes.mockResolvedValue(2);
    // Each Compute's latest listing: WAL counts, registry layers do not.
    const row = (computeId: string, day: string, consumer: string, bytes: number) => ({
        computeId,
        day: new Date(day),
        consumer,
        bytes: BigInt(bytes),
        measuredAt: new Date(day),
    });
    mocks.usageRows.mockResolvedValue([
        row("eu", "2026-12-06", "WAL", 5000),
        row("eu", "2026-12-07", "WAL", 300),
        row("eu", "2026-12-07", "WAL", 200),
        row("us", "2026-12-05", "WAL", 1000),
    ]);
    await expect(fastployBackupsService.usage("org-1")).resolves.toEqual({
        usedBytes: 3 * 1024 ** 3 + 1500,
        allowanceBytes: 20 * 1024 ** 3,
    });
    expect(mocks.aggregate).toHaveBeenCalledWith({
        where: {
            deletedAt: null,
            run: { organizationId: "org-1", policy: { deletedAt: null, storageConnection: { managed: true } } },
        },
        _sum: { sizeBytes: true },
    });
    expect(mocks.countNodes).toHaveBeenCalledWith({
        where: { status: { in: ["ACTIVE", "OFFLINE"] }, compute: { organizationId: "org-1" } },
    });
});

it("gives an Organization without backups or Servers the allowance of one Server", async () => {
    mocks.usageRows.mockResolvedValue([]);
    mocks.aggregate.mockResolvedValue({ _sum: { sizeBytes: null } });
    mocks.countNodes.mockResolvedValue(0);
    await expect(fastployBackupsService.usage("org-1")).resolves.toEqual({
        usedBytes: 0,
        allowanceBytes: 10 * 1024 ** 3,
    });
});

const policy = "11111111-1111-4111-8111-111111111111";
const runKey = (run: string, file = "artifact.data.part000001", org = "org-1", pol = policy) =>
    `organizations/${org}/backup-policies/${pol}/runs/${run}/${file}`;
const listed = (keys: string[], lastModified = new Date("2026-01-01T00:00:00Z")) => ({
    Contents: keys.map((Key) => ({ Key, LastModified: lastModified })),
    IsTruncated: false,
});
const deletedKeys = () =>
    mocks.send.mock.calls
        .map(([command]) => command)
        .filter(({ name }) => name === "delete")
        .flatMap(({ input }) => input.Delete.Objects.map(({ Key }: { Key: string }) => Key));

it("sweeps only what no backup or Compute needs, deleted schedules' backups and WAL at once, and marks their backups", async () => {
    const [failed, kept, unknown, deletedCompute, liveCompute, deletedPolicy, deletedRun] = [
        "33333333-3333-4333-8333-333333333333",
        "44444444-4444-4444-8444-444444444444",
        "55555555-5555-4555-8555-555555555555",
        "66666666-6666-4666-8666-666666666666",
        "77777777-7777-4777-8777-777777777777",
        "88888888-8888-4888-8888-888888888888",
        "99999999-9999-4999-8999-999999999999",
    ];
    const image = (compute: string) => `organizations/org-1/computes/${compute}/registry/docker/registry/v2/blobs/x`;
    const walKey = (pol: string) => `organizations/org-1/backup-policies/${pol}/runs/wal/1/000000010000000000000001`;
    mocks.send.mockImplementation(async ({ name }) =>
        name === "delete"
            ? {}
            : listed([
                  runKey(failed),
                  runKey(kept),
                  runKey(unknown),
                  runKey(kept, "artifact.data.part000001", "other-org"),
                  walKey(policy),
                  runKey(deletedRun, "artifact.data.part000001", "org-1", deletedPolicy),
                  walKey(deletedPolicy),
                  "organizations/org-1/notes.txt",
                  image(deletedCompute),
                  image(liveCompute),
              ]),
    );
    mocks.organizations.mockResolvedValue([{ id: "org-1" }]);
    mocks.computes.mockResolvedValue([{ id: liveCompute }]);
    const now = new Date("2026-10-01T05:30:00Z");
    mocks.policies.mockResolvedValue([
        { id: policy, deletedAt: null },
        { id: deletedPolicy, deletedAt: now },
    ]);
    mocks.runs.mockResolvedValue([
        { id: failed, status: "FAILED", artifact: { deletedAt: null } },
        { id: kept, status: "COMPLETED", artifact: { deletedAt: null } },
    ]);
    await expect(fastployBackupsService.sweep(now)).resolves.toBe(4);
    expect(deletedKeys()).toEqual([
        runKey(failed),
        runKey(deletedRun, "artifact.data.part000001", "org-1", deletedPolicy),
        walKey(deletedPolicy),
        image(deletedCompute),
    ]);
    expect(mocks.runs.mock.calls[0][0].where.id.in).not.toContain(undefined);
    expect(mocks.markDeleted).toHaveBeenCalledWith({
        where: {
            deletedAt: null,
            run: { policy: { deletedAt: { not: null }, storageConnection: { managed: true } } },
        },
        data: { deletedAt: now, deletionStatus: "COMPLETED" },
    });
});

it("sweeps nothing while Fastploy Backups is switched off", async () => {
    vi.stubEnv("FP_BACKUPS_R2_BUCKET", "");
    await expect(fastployBackupsService.sweep()).resolves.toBe(0);
    expect(mocks.send).not.toHaveBeenCalled();
});

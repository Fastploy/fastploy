import {
    CreateMultipartUploadCommand,
    DeleteObjectCommand,
    GetObjectCommand,
    HeadBucketCommand,
    ListMultipartUploadsCommand,
    ListObjectsV2Command,
    ListPartsCommand,
    PutObjectCommand,
    UploadPartCommand,
} from "@aws-sdk/client-s3";
import { createBucket, objectStorageClient, startObjectStorage, type TestObjectStorage } from "@/__tests__/minio.utils";
import {
    createPrismaTestContext,
    createTestOrganizationAndCompute,
    createTestProjectAndEnvironment,
} from "@/__tests__/prisma-test.utils";
import dataAccess from "@/server/adapters/db.client";
import backupPolicyUtils from "@/server/backups/backup-policy.utils";
import computeSettingService from "@/server/compute/compute-setting.service";
import computeStorageService, { type ComputeStorage } from "@/server/compute/compute-storage.service";
import {
    type MintedCredential,
    registryPrefix,
    type StorageConsumer,
    walCredentialPrefix,
} from "@/server/compute/compute-storage.utils";
import computeStorageUsageService from "@/server/compute/compute-storage-usage.service";
import { ParamService } from "@/server/platform/param.service";
import { CryptoUtils } from "@/server/utils/crypto.utils";

const BUCKET = "compute-storage";
const ROLE = "arn:minio:iam:::role/fastploy";

/**
 * MinIO with a named role scopes each credential with an STS session policy, as Amazon S3 does: the prefix checks below
 * are MinIO's own, not Fastploy's.
 */
describe("credentials per Compute prefix on MinIO", () => {
    createPrismaTestContext("compute-storage");
    let minio: TestObjectStorage;
    /** This machine's address of MinIO, as an IP: the control plane resolves no customer hostname to a private one. */
    let endpoint: string;

    beforeAll(async () => {
        minio = await startObjectStorage();
        endpoint = minio.endpoint.replace("localhost", "127.0.0.1");
        await createBucket(minio, BUCKET, endpoint);
    }, 120_000);
    afterAll(async () => {
        await minio?.stop();
    });

    const storage = (roleArn: string | null): ComputeStorage => ({
        connectionId: "minio",
        bucket: BUCKET,
        endpoint,
        region: "us-east-1",
        pathStyle: true,
        scoping: roleArn ? "STS" : "KEY",
        key: { accessKeyId: minio.accessKeyId, secretAccessKey: minio.secretAccessKey },
        roleArn,
    });
    const s3 = (credential: MintedCredential) => objectStorageClient(minio, endpoint, credential);
    const list = (credential: MintedCredential, prefix: string) =>
        s3(credential).send(new ListObjectsV2Command({ Bucket: BUCKET, Prefix: prefix }));
    const put = (credential: MintedCredential, key: string) =>
        s3(credential).send(new PutObjectCommand({ Bucket: BUCKET, Key: key, Body: "data" }));
    const refusal = (attempt: Promise<unknown>) =>
        attempt.then(
            () => "allowed",
            (error: Error) => error.name,
        );

    /** Two Computes' registries and two databases' WAL streams in one bucket. */
    const organization = crypto.randomUUID();
    const consumers: [StorageConsumer, string, string][] = [
        ["REGISTRY", "registry", registryPrefix(organization, "compute-a")],
        ["REGISTRY", "registry", registryPrefix(organization, "compute-b")],
        ["WAL", "policy-a", walCredentialPrefix(backupPolicyUtils.walPrefix(organization, "policy-a"))],
        ["WAL", "policy-b", walCredentialPrefix(backupPolicyUtils.walPrefix(organization, "policy-b"))],
    ];

    it("lets each credential check the bucket, list, read and write exactly its own prefix", async () => {
        for (const [, , prefix] of consumers) await put(minio, `${prefix}seed`);
        for (const [consumer, subject, prefix] of consumers) {
            const credential = await computeStorageService.mint(storage(ROLE), consumer, subject, prefix);
            expect(credential.sessionToken).toBeTruthy();
            expect(credential.expiresAt?.getTime()).toBeGreaterThan(Date.now() + 11 * 3_600_000);

            // The registry's and Barman's clients check the bucket exists first.
            await expect(s3(credential).send(new HeadBucketCommand({ Bucket: BUCKET }))).resolves.toBeDefined();
            const own = await list(credential, prefix);
            expect(own.Contents?.map(({ Key }) => Key)).toEqual([`${prefix}seed`]);
            await expect(put(credential, `${prefix}written`)).resolves.toBeDefined();

            // Every other consumer's prefix, one that only starts like its own, and the bucket are closed to it.
            for (const [, , other] of consumers.filter(([, , other]) => other !== prefix)) {
                expect(await refusal(list(credential, other)), `${prefix} listing ${other}`).toBe("AccessDenied");
                expect(await refusal(put(credential, `${other}written`))).toBe("AccessDenied");
                const read = s3(credential).send(new GetObjectCommand({ Bucket: BUCKET, Key: `${other}seed` }));
                expect(await refusal(read)).toBe("AccessDenied");
            }
            for (const wider of [prefix.replace(/\/$/, ""), `organizations/${organization}/`, ""])
                expect(await refusal(list(credential, wider)), `${prefix} listing ${wider}`).toBe("AccessDenied");
        }
    });

    it("lets a Backup's run write its own folder without deleting, and a restore only read the schedule's", async () => {
        const policyPrefix = `organizations/${organization}/backup-policies/policy-c/`;
        const run = `${policyPrefix}runs/run-1/`;
        const earlier = `${policyPrefix}runs/run-0/artifact.data`;
        await put(minio, earlier);
        const remove = (credential: MintedCredential, key: string) =>
            s3(credential).send(new DeleteObjectCommand({ Bucket: BUCKET, Key: key }));
        const read = (credential: MintedCredential, key: string) =>
            s3(credential).send(new GetObjectCommand({ Bucket: BUCKET, Key: key }));

        const backup = await computeStorageService.mint(storage(ROLE), "BACKUP", "run-1", run);
        await expect(put(backup, `${run}artifact.data`)).resolves.toBeDefined();
        await expect(read(backup, `${run}artifact.data`)).resolves.toBeDefined();
        expect(await refusal(remove(backup, `${run}artifact.data`))).toBe("AccessDenied");
        expect(await refusal(remove(backup, earlier))).toBe("AccessDenied");
        expect(await refusal(put(backup, earlier))).toBe("AccessDenied");
        expect(await refusal(read(backup, earlier))).toBe("AccessDenied");

        const restore = await computeStorageService.mint(storage(ROLE), "RESTORE", "restore-1", policyPrefix);
        await expect(read(restore, earlier)).resolves.toBeDefined();
        await expect(list(restore, `${policyPrefix}runs/`)).resolves.toBeDefined();
        expect(await refusal(put(restore, `${policyPrefix}runs/run-2/artifact.data`))).toBe("AccessDenied");
        expect(await refusal(remove(restore, earlier))).toBe("AccessDenied");
        expect(await refusal(read(restore, `organizations/${organization}/backup-policies/policy-d/x`))).toBe(
            "AccessDenied",
        );
        // Everything stays: no run of the runner holds a credential that deletes a Backup.
        await expect(read(minio, `${run}artifact.data`)).resolves.toBeDefined();
        await expect(read(minio, earlier)).resolves.toBeDefined();
    });

    it("lets only the registry list the bucket's multipart uploads", async () => {
        const registry = registryPrefix(organization, "compute-a");
        const wal = walCredentialPrefix(backupPolicyUtils.walPrefix(organization, "policy-a"));
        await objectStorageClient(minio, endpoint).send(
            new CreateMultipartUploadCommand({ Bucket: BUCKET, Key: `${registry}upload` }),
        );
        const uploads = (credential: MintedCredential) =>
            s3(credential).send(new ListMultipartUploadsCommand({ Bucket: BUCKET, Prefix: registry }));
        await expect(
            uploads(await computeStorageService.mint(storage(ROLE), "REGISTRY", "registry", registry)),
        ).resolves.toBeDefined();
        const walCredential = await computeStorageService.mint(storage(ROLE), "WAL", "policy-a", wal);
        expect(await refusal(uploads(walCredential))).toBe("AccessDenied");
    });

    it("ends the uploads that were cut before a moment, and leaves later ones under way", async () => {
        const client = objectStorageClient(minio, endpoint);
        // MinIO lists the uploads of one whole key only; R2 and Amazon S3 list a prefix's.
        const key = `${registryPrefix(organization, "compute-a")}docker/registry/v2/repositories/app/_uploads/1/data`;
        const upload = { Bucket: BUCKET, Key: key };
        const { UploadId } = await client.send(new CreateMultipartUploadCommand(upload));
        await client.send(new UploadPartCommand({ ...upload, UploadId, PartNumber: 1, Body: "half a layer" }));
        const parts = () => refusal(client.send(new ListPartsCommand({ ...upload, UploadId })));

        const { Uploads } = await client.send(new ListMultipartUploadsCommand({ Bucket: BUCKET, Prefix: key }));
        const begun = Uploads?.[0]?.Initiated?.getTime() ?? 0;
        await expect(computeStorageService.abortUploads(storage(null), key, new Date(begun))).resolves.toBe(0);
        expect(await parts()).toBe("allowed");
        await expect(computeStorageService.abortUploads(storage(null), key, new Date(begun + 1))).resolves.toBe(1);
        expect(await parts()).toBe("NoSuchUpload");
    });

    it("hands storage without a role its own key, which reaches the whole bucket", async () => {
        const credential = await computeStorageService.mint(
            storage(null),
            "REGISTRY",
            "registry",
            consumers[0]?.[2] ?? "",
        );

        expect(credential).toEqual({ accessKeyId: minio.accessKeyId, secretAccessKey: minio.secretAccessKey });
        await expect(list(credential, "")).resolves.toBeDefined();
    });

    it("checks before saving that a connection with a role can mint scoped credentials", async () => {
        const connection = { bucketName: BUCKET, endpoint, region: "us-east-1", usePathStyle: true, roleArn: ROLE };
        const key = { accessKeyId: minio.accessKeyId, secretAccessKey: minio.secretAccessKey };
        await expect(computeStorageService.checkScoping(connection, key)).resolves.toBeUndefined();
        await expect(
            computeStorageService.checkScoping(connection, { ...key, secretAccessKey: "wrong" }),
        ).rejects.toThrow(`The key cannot assume ${ROLE}`);
    });

    it("meters each consumer's prefix daily, and counts nothing outside it", async () => {
        const { organization: owner, compute } = await createTestOrganizationAndCompute("compute-storage");
        const connection = await dataAccess.client.objectStorageConnection.create({
            data: {
                organizationId: owner.id,
                name: "MinIO",
                bucketName: BUCKET,
                endpoint,
                region: "us-east-1",
                usePathStyle: true,
                roleArn: ROLE,
                encryptedAccessKeyId: CryptoUtils.encrypt(minio.accessKeyId),
                encryptedSecretKey: CryptoUtils.encrypt(minio.secretAccessKey),
            },
        });
        await computeSettingService.save(compute.id, ParamService.REGISTRY_SOTRAGE_LOCATION, connection.id);
        const { project, environment } = await createTestProjectAndEnvironment("compute-storage", owner.id, compute.id);
        const app = await dataAccess.client.app.create({
            data: { name: "db", projectId: project.id, environmentId: environment.id, appType: "POSTGRES" },
        });
        const policy = await dataAccess.client.backupPolicy.create({
            data: {
                organizationId: owner.id,
                computeId: compute.id,
                environmentId: environment.id,
                appId: app.id,
                storageConnectionId: connection.id,
                name: "Continuous",
                kind: "POSTGRES_PHYSICAL",
                schedule: "0 2 * * *",
                encryptedRecoveryKey: CryptoUtils.encrypt("recovery"),
            },
        });
        const images = registryPrefix(owner.id, compute.id);
        const wal = walCredentialPrefix(backupPolicyUtils.walPrefix(owner.id, policy.id));
        const sizes: [string, number][] = [
            [`${images}docker/registry/v2/blobs/a`, 1000],
            [`${images}docker/registry/v2/blobs/b`, 500],
            [`${wal}000000010000000000000001`, 16],
            [`organizations/${owner.id}/computes/elsewhere/registry/blob`, 4],
        ];
        for (const [key, size] of sizes)
            await objectStorageClient(minio, endpoint).send(
                new PutObjectCommand({ Bucket: BUCKET, Key: key, Body: "x".repeat(size) }),
            );
        const now = new Date();
        const aborts = vi.spyOn(computeStorageService, "abortUploads");
        onTestFinished(() => aborts.mockRestore());

        await computeStorageUsageService.measureCompute(compute, now);
        // Of the registry only: a Backup run ends its own uploads.
        expect(aborts).toHaveBeenCalledExactlyOnceWith(
            expect.objectContaining({ bucket: BUCKET }),
            images,
            new Date(now.getTime() - 24 * 60 * 60_000),
        );
        aborts.mockRejectedValueOnce(new Error("AccessDenied"));
        const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
        onTestFinished(() => warn.mockRestore());
        await computeStorageUsageService.measureCompute(compute, now);
        expect(warn).toHaveBeenCalledOnce();

        const rows = await dataAccess.client.computeStorageUsage.findMany({
            where: { computeId: compute.id },
            orderBy: { consumer: "asc" },
            select: { consumer: true, prefix: true, bytes: true, objects: true, storageConnectionId: true },
        });
        expect(rows).toEqual([
            {
                consumer: "REGISTRY",
                prefix: images,
                bytes: BigInt(1500),
                objects: 2,
                storageConnectionId: connection.id,
            },
            { consumer: "WAL", prefix: wal, bytes: BigInt(16), objects: 1, storageConnectionId: connection.id },
        ]);
        await expect(computeStorageUsageService.forOrganization(owner.id, now)).resolves.toEqual([
            {
                computeId: compute.id,
                computeName: compute.name,
                storageConnectionId: connection.id,
                imagesBytes: 1500,
                walBytes: 16,
                measuredAt: now,
            },
        ]);
    });
});

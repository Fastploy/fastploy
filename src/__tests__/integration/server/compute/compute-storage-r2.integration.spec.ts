import {
    AbortMultipartUploadCommand,
    CreateMultipartUploadCommand,
    DeleteObjectsCommand,
    GetObjectCommand,
    HeadBucketCommand,
    ListMultipartUploadsCommand,
    ListObjectsV2Command,
    PutObjectCommand,
    S3Client,
} from "@aws-sdk/client-s3";
import backupPolicyUtils from "@/server/backups/backup-policy.utils";
import computeStorageService, { type ComputeStorage } from "@/server/compute/compute-storage.service";
import {
    type MintedCredential,
    registryPrefix,
    type StorageConsumer,
    walCredentialPrefix,
} from "@/server/compute/compute-storage.utils";

/**
 * The credentials per Compute prefix against R2 itself: R2 must keep a credential that Fastploy signs
 * locally from a parent key to its own prefix. It runs only where the drill bucket's key is given
 * (FP_TEST_R2_ACCOUNT_ID, FP_TEST_R2_BUCKET, FP_TEST_R2_ACCESS_KEY_ID, FP_TEST_R2_SECRET_ACCESS_KEY, in the
 * development vault), never against Fastploy Backups' production bucket. The internet guard lets it reach R2 only
 * when FP_TEST_INTERNET_HOSTS names the account's endpoint:
 * `zeeli-vault run -- sh -c 'FP_TEST_INTERNET_HOSTS="$FP_TEST_R2_ACCOUNT_ID.r2.cloudflarestorage.com" yarn vitest run
 * src/__tests__/integration/server/compute/compute-storage-r2.integration.spec.ts'`.
 */
const drill = {
    accountId: process.env.FP_TEST_R2_ACCOUNT_ID ?? "",
    bucket: process.env.FP_TEST_R2_BUCKET ?? "",
    accessKeyId: process.env.FP_TEST_R2_ACCESS_KEY_ID ?? "",
    secretAccessKey: process.env.FP_TEST_R2_SECRET_ACCESS_KEY ?? "",
};
const endpoint = `https://${drill.accountId}.r2.cloudflarestorage.com`;

describe.runIf(Object.values(drill).every(Boolean))("credentials per Compute prefix on R2", () => {
    const storage: ComputeStorage = {
        connectionId: "r2-drill",
        bucket: drill.bucket,
        endpoint,
        region: "auto",
        pathStyle: true,
        scoping: "R2",
        key: { accessKeyId: drill.accessKeyId, secretAccessKey: drill.secretAccessKey },
        roleArn: null,
    };
    const client = (credentials: MintedCredential) =>
        new S3Client({ region: "auto", endpoint, forcePathStyle: true, credentials, maxAttempts: 2 });
    const parent = client(storage.key);
    const list = (credential: MintedCredential, prefix: string) =>
        client(credential).send(new ListObjectsV2Command({ Bucket: drill.bucket, Prefix: prefix }));
    const put = (credential: MintedCredential, key: string) =>
        client(credential).send(new PutObjectCommand({ Bucket: drill.bucket, Key: key, Body: "data" }));
    const refusal = (attempt: Promise<unknown>) =>
        attempt.then(
            () => "allowed",
            (error: Error) => error.name,
        );

    /** Two Computes' registries and two databases' WAL streams of one run's Organization, in the drill bucket. */
    const organization = `r2-drill-${crypto.randomUUID()}`;
    const consumers: [StorageConsumer, string, string][] = [
        ["REGISTRY", "registry", registryPrefix(organization, "compute-a")],
        ["REGISTRY", "registry", registryPrefix(organization, "compute-b")],
        ["WAL", "policy-a", walCredentialPrefix(backupPolicyUtils.walPrefix(organization, "policy-a"))],
        ["WAL", "policy-b", walCredentialPrefix(backupPolicyUtils.walPrefix(organization, "policy-b"))],
    ];

    afterAll(async () => {
        // Everything this run wrote goes, with the drill bucket's parent key.
        const listed = await parent.send(
            new ListObjectsV2Command({ Bucket: drill.bucket, Prefix: `organizations/${organization}/` }),
        );
        const keys = (listed.Contents ?? []).map(({ Key }) => ({ Key }));
        if (keys.length)
            await parent.send(new DeleteObjectsCommand({ Bucket: drill.bucket, Delete: { Objects: keys } }));
        const uploads = await parent.send(
            new ListMultipartUploadsCommand({ Bucket: drill.bucket, Prefix: `organizations/${organization}/` }),
        );
        expect(uploads.Uploads ?? []).toHaveLength(0);
    });

    it("lets each credential check the bucket, list, read and write exactly its own prefix", {
        timeout: 120_000,
    }, async () => {
        for (const [, , prefix] of consumers) await put(storage.key, `${prefix}seed`);
        for (const [consumer, subject, prefix] of consumers) {
            const credential = await computeStorageService.mint(storage, consumer, subject, prefix);
            expect(credential.sessionToken).toBeTruthy();
            expect(credential.expiresAt?.getTime()).toBeGreaterThan(Date.now() + 71 * 3_600_000);

            await expect(
                client(credential).send(new HeadBucketCommand({ Bucket: drill.bucket })),
            ).resolves.toBeDefined();
            const own = await list(credential, prefix);
            expect(own.Contents?.map(({ Key }) => Key)).toEqual([`${prefix}seed`]);
            await expect(put(credential, `${prefix}written`)).resolves.toBeDefined();
            const read = await client(credential).send(
                new GetObjectCommand({ Bucket: drill.bucket, Key: `${prefix}written` }),
            );
            expect(await read.Body?.transformToString()).toBe("data");

            for (const [, , other] of consumers.filter(([, , other]) => other !== prefix)) {
                expect(await refusal(list(credential, other)), `${prefix} listing ${other}`).toBe("AccessDenied");
                expect(await refusal(put(credential, `${other}written`)), `${prefix} writing ${other}`).toBe(
                    "AccessDenied",
                );
                const theirs = client(credential).send(
                    new GetObjectCommand({ Bucket: drill.bucket, Key: `${other}seed` }),
                );
                expect(await refusal(theirs), `${prefix} reading ${other}`).toBe("AccessDenied");
            }
            for (const wider of [`organizations/${organization}/`, ""])
                expect(await refusal(list(credential, wider)), `${prefix} listing ${wider}`).toBe("AccessDenied");
        }
    });

    it("lets only the registry list and abort its multipart uploads", { timeout: 60_000 }, async () => {
        const [[, , registry], , [, , wal]] = consumers;
        const registryCredential = await computeStorageService.mint(storage, "REGISTRY", "registry", registry);
        const walCredential = await computeStorageService.mint(storage, "WAL", "policy-a", wal);
        const started = await client(registryCredential).send(
            new CreateMultipartUploadCommand({ Bucket: drill.bucket, Key: `${registry}upload` }),
        );
        expect(started.UploadId).toBeTruthy();
        const uploads = (credential: MintedCredential) =>
            client(credential).send(new ListMultipartUploadsCommand({ Bucket: drill.bucket, Prefix: registry }));
        const listed = await uploads(registryCredential);
        expect(listed.Uploads?.map(({ Key }) => Key)).toEqual([`${registry}upload`]);
        expect(await refusal(uploads(walCredential))).toBe("AccessDenied");
        await client(registryCredential).send(
            new AbortMultipartUploadCommand({
                Bucket: drill.bucket,
                Key: `${registry}upload`,
                UploadId: started.UploadId,
            }),
        );
    });
});

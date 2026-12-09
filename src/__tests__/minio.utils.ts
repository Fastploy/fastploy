import { CreateBucketCommand, S3Client } from "@aws-sdk/client-s3";
import { GenericContainer, type StartedNetwork, type StartedTestContainer, Wait } from "testcontainers";
import { testContainerOwnerLabels } from "./testcontainers-owner.utils";

/** MinIO publishes no images of its own; this is the community fork's build. */
const MINIO_IMAGE =
    "pgsty/minio:RELEASE.2026-08-04T00-00-00Z@sha256:b6bfe7239bfc83fb90d31612d9704d86039dd714f7904b3f1ad68f211e602372";
const PORT = 9000;

/** A MinIO server and its root key, which may assume any role, as an Amazon S3 key with a role may. */
export type TestObjectStorage = {
    /** Where this machine reaches it. */
    endpoint: string;
    accessKeyId: string;
    secretAccessKey: string;
    stop: () => Promise<void>;
};

/** Starts MinIO; on `network`, other containers reach it as `minio:9000`. */
export async function startObjectStorage(network?: StartedNetwork): Promise<TestObjectStorage> {
    const accessKeyId = "fastploy-test";
    const secretAccessKey = "fastploy-test-secret";
    const image = new GenericContainer(MINIO_IMAGE);
    const container: StartedTestContainer = await (network
        ? image.withNetwork(network).withNetworkAliases("minio")
        : image
    )
        .withCommand(["server", "/data"])
        .withEnvironment({ MINIO_ROOT_USER: accessKeyId, MINIO_ROOT_PASSWORD: secretAccessKey })
        .withExposedPorts(PORT)
        .withWaitStrategy(Wait.forHttp("/minio/health/live", PORT))
        .withLabels(testContainerOwnerLabels())
        .start();
    return {
        endpoint: `http://${container.getHost()}:${container.getMappedPort(PORT)}`,
        accessKeyId,
        secretAccessKey,
        stop: async () => {
            await container.stop();
        },
    };
}

/** An S3 client of the server with its root key, as the specs check what each credential reaches. */
export function objectStorageClient(
    storage: Pick<TestObjectStorage, "accessKeyId" | "secretAccessKey">,
    endpoint: string,
    credentials: { accessKeyId: string; secretAccessKey: string; sessionToken?: string } = storage,
) {
    return new S3Client({ region: "us-east-1", endpoint, forcePathStyle: true, credentials });
}

export async function createBucket(storage: TestObjectStorage, bucket: string, endpoint = storage.endpoint) {
    await objectStorageClient(storage, endpoint)
        .send(new CreateBucketCommand({ Bucket: bucket }))
        .catch((error: Error) => {
            if (error.name !== "BucketAlreadyOwnedByYou") throw error;
        });
}

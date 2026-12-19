import { type FakeServer, startFakeAgent } from "@/__tests__/fake-agent.utils";
import { createPrismaTestContext, createTestProjectAndEnvironment } from "@/__tests__/prisma-test.utils";
import backupExecutionService from "@/server/backups/backup-execution.service";
import backupPolicyService from "@/server/backups/backup-policy.service";
import agentWorkService from "@/server/compute/agent-work.service";
import { closeListenConnection } from "@/server/signals/notify";
import { CryptoUtils } from "@/server/utils/crypto.utils";
import { EnvVarUtils } from "@/server/utils/env-var.utils";
import { taskRunZodModel } from "@/shared/agent-protocol/v1/runtime";

const BUCKET_KEY = { accessKeyId: "bucket-key-id", secretAccessKey: "bucket-secret" };
const REFUSAL =
    "The key of Plain S3 reaches its whole bucket, so only Production Environments back up to it and restore from it. Name a role on the Storage Connection to use it here.";

/**
 * A Storage Connection that can mint no credential limited to one run (`KEY` scoping: an S3 endpoint other than R2 or
 * Amazon S3, without a role) hands a run its own bucket key, which reaches and deletes every Backup in the bucket. Only a
 * Production database's runs get it, sealed to their Server; any other Environment's schedule is refused when saved,
 * and one saved before is refused when it starts, with nothing sent to a Server.
 */
describe("a bucket's own key in the runs of the backup runner", () => {
    const ctx = createPrismaTestContext("backup-run-credentials");
    const db = () => ctx.getDataAccess().client;
    let fake: Awaited<ReturnType<typeof startFakeAgent>> | undefined;

    beforeEach(() => {
        vi.stubEnv("BETTER_AUTH_SECRET", "backup-run-credentials-integration-secret");
        vi.stubEnv("FP_PLATFORM_DOMAIN", "fastploy.test");
        vi.stubEnv("FP_AGENT_GATEWAY_KEY", "backup-run-credentials-integration-gateway-key");
        vi.stubEnv("FP_BACKUP_RUNNER_IMAGE", `ghcr.io/fastploy/backup-runner@sha256:${"a".repeat(64)}`);
    });
    afterEach(async () => {
        await fake?.close();
        vi.unstubAllEnvs();
    });
    afterAll(() => closeListenConnection());

    async function seed() {
        fake = await startFakeAgent({ servers: 1 });
        const compute = await db().compute.findUniqueOrThrow({ where: { id: fake.computeId } });
        const organizationId = compute.organizationId;
        const { project, environment } = await createTestProjectAndEnvironment("Backups", organizationId, compute.id);
        const staging = await db().environment.create({
            data: {
                id: crypto.randomUUID(),
                organizationId,
                projectId: project.id,
                computeId: compute.id,
                name: "Staging",
                slug: "staging",
                type: "STAGING",
            },
        });
        const storage = await db().objectStorageConnection.create({
            data: {
                organizationId,
                name: "Plain S3",
                bucketName: "backups",
                endpoint: "https://s3.storage.example.com",
                region: "us-east-1",
                encryptedAccessKeyId: CryptoUtils.encrypt(BUCKET_KEY.accessKeyId),
                encryptedSecretKey: CryptoUtils.encrypt(BUCKET_KEY.secretAccessKey),
            },
        });
        const database = (environmentId: string, previewSourceAppId?: string) =>
            db().app.create({
                data: {
                    name: `postgres-${environmentId.slice(0, 8)}${previewSourceAppId ? "-preview" : ""}`,
                    appType: "POSTGRES",
                    projectId: project.id,
                    environmentId,
                    previewSourceAppId,
                    previewPullRequest: previewSourceAppId ? 7 : undefined,
                    containerImageSource: "postgres:18",
                    encryptedVariables: EnvVarUtils.encrypt({
                        POSTGRES_DB: "app",
                        POSTGRES_USER: "app",
                        POSTGRES_PASSWORD: "app-password",
                    }),
                    appPorts: { create: [{ port: 5432 }] },
                    // It ran, so it holds data to back up.
                    deployments: {
                        create: [{ id: crypto.randomUUID(), status: "APPLIED", forceBuild: false, trigger: "MANUAL" }],
                    },
                },
            });
        const schedule = (appId: string) => ({
            appId,
            storageConnectionId: storage.id,
            name: "Daily",
            kind: "DATABASE_LOGICAL" as const,
            schedule: "0 3 * * *",
            enabled: true,
            verificationMode: "MANUAL" as const,
            retentionMode: "COUNT" as const,
            retentionCount: 7,
        });
        const [server] = fake.servers;
        assert.isDefined(server);
        return { organizationId, computeId: compute.id, environment, staging, server, database, schedule };
    }

    /** The runner's spec of the next `task.run` the Server receives, opened as the Agent opens it. */
    async function deliveredSpec(server: FakeServer) {
        await agentWorkService.deliver(server.id);
        const item = server.operations("task.run").at(-1);
        assert.isDefined(item);
        const payload = taskRunZodModel.parse(item.payload);
        const artifact = await db().sealedArtifact.findUniqueOrThrow({ where: { hash: payload.spec.sealed ?? "" } });
        expect(artifact.serverId).toBe(server.id);
        const bundle = JSON.parse(server.identity.open(Buffer.from(artifact.sealed)).toString("utf8")) as {
            files: { path: string; content: string }[];
        };
        const file = bundle.files.find(({ path }) => path === "/run/fastploy/spec.json");
        return JSON.parse(Buffer.from(file?.content ?? "", "base64").toString("utf8"));
    }

    it("seals the bucket's key into a Production database's Backup, and to its Server only", async () => {
        const { organizationId, environment, server, database, schedule } = await seed();
        const app = await database(environment.id);
        const policy = await backupPolicyService.save(organizationId, schedule(app.id));

        const run = await backupExecutionService.startManual(organizationId, policy.id);

        expect(await db().backupRun.findUniqueOrThrow({ where: { id: run.id } })).toMatchObject({ status: "RUNNING" });
        const spec = await deliveredSpec(server);
        expect(spec.storage).toMatchObject({
            bucket: "backups",
            accessKey: BUCKET_KEY.accessKeyId,
            secretKey: BUCKET_KEY.secretAccessKey,
        });
        expect(spec.storage.sessionToken).toBeUndefined();
    });

    it("refuses to save a schedule of a Staging database or a preview to it", async () => {
        const { organizationId, environment, staging, database, schedule } = await seed();
        const stagingApp = await database(staging.id);
        const source = await database(environment.id);
        const preview = await database(staging.id, source.id);

        await expect(backupPolicyService.save(organizationId, schedule(stagingApp.id))).rejects.toThrow(REFUSAL);
        await expect(backupPolicyService.save(organizationId, schedule(preview.id))).rejects.toThrow(REFUSAL);
        expect(await db().backupPolicy.count()).toBe(0);
    });

    it("fails a Staging database's Backup saved before, sending nothing to a Server", async () => {
        const { organizationId, computeId, staging, server, database, schedule } = await seed();
        const app = await database(staging.id);
        const { storageConnectionId } = schedule(app.id);
        const policy = await db().backupPolicy.create({
            data: {
                organizationId,
                computeId,
                environmentId: staging.id,
                appId: app.id,
                storageConnectionId,
                name: "Daily",
                kind: "DATABASE_LOGICAL",
                databaseEngine: "POSTGRESQL",
                databaseVersion: "18",
                schedule: "0 3 * * *",
                encryptedRecoveryKey: CryptoUtils.encrypt("recovery-key"),
            },
        });

        await expect(backupExecutionService.startManual(organizationId, policy.id)).rejects.toThrow(REFUSAL);

        expect(await db().backupRun.findFirstOrThrow({ where: { policyId: policy.id } })).toMatchObject({
            status: "FAILED",
            errorCode: "SCHEDULE_FAILED",
            errorMessage: REFUSAL,
            taskId: null,
        });
        await agentWorkService.deliver(server.id);
        expect(server.operations("task.run")).toEqual([]);
        expect(await db().task.count()).toBe(0);
    });
});

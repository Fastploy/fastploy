import {
    createPrismaTestContext,
    createTestOrganizationAndCompute,
    createTestProjectAndEnvironment,
} from "@/__tests__/prisma-test.utils";
import { pruneExpiredRecords } from "@/server/utils/record-retention.utils";

describe("Backup history retention", () => {
    const ctx = createPrismaTestContext("backup-history-retention");
    const db = () => ctx.getDataAccess().client;
    const now = new Date("2026-12-19T12:00:00.000Z");
    const old = new Date("2026-11-01T00:00:00.000Z");
    const recent = new Date("2026-12-10T00:00:00.000Z");

    async function schedule() {
        const { organization, compute } = await createTestOrganizationAndCompute("history");
        const { project, environment } = await createTestProjectAndEnvironment("history", organization.id, compute.id);
        const app = await db().app.create({
            data: { name: "Postgres", appType: "POSTGRES", projectId: project.id, environmentId: environment.id },
        });
        const storage = await db().objectStorageConnection.create({
            data: {
                name: "Backups",
                organizationId: organization.id,
                bucketName: "test",
                endpoint: "https://storage.example.test",
                region: "test",
                encryptedAccessKeyId: "test",
                encryptedSecretKey: "test",
            },
        });
        const policy = await db().backupPolicy.create({
            data: {
                organizationId: organization.id,
                computeId: compute.id,
                environmentId: environment.id,
                appId: app.id,
                storageConnectionId: storage.id,
                name: "Physical",
                kind: "POSTGRES_PHYSICAL",
                schedule: "0 0 * * *",
                encryptedRecoveryKey: "test",
            },
        });
        const run = (status: string, createdAt: Date) =>
            db().backupRun.create({
                data: {
                    organizationId: organization.id,
                    computeId: compute.id,
                    policyId: policy.id,
                    status,
                    createdAt,
                },
            });
        /** A Backup whose data retention deleted at `deletedAt`, or still kept without it. */
        const backup = async (createdAt: Date, deletedAt?: Date, parentArtifactId?: string) => {
            const { id } = await run("COMPLETED", createdAt);
            const artifact = await db().backupArtifact.create({
                data: {
                    runId: id,
                    kind: parentArtifactId ? "POSTGRES_PHYSICAL_INCREMENTAL" : "POSTGRES_PHYSICAL_FULL",
                    parentArtifactId,
                    completedAt: createdAt,
                    ...(deletedAt ? { deletedAt, deletionStatus: "COMPLETED" } : {}),
                },
            });
            return { id, artifact };
        };
        return { organization, compute, run, backup };
    }

    it("deletes month-old failures and Backups whose data is gone, and keeps whatever still restores or is named", async () => {
        const { organization, compute, run, backup } = await schedule();
        await run("FAILED", old);
        await run("CANCELLED", old);
        const recentFailure = await run("FAILED", recent);
        const stillRunning = await run("RUNNING", old);
        const kept = await backup(old);
        const gone = await backup(old, old);
        const recentlyGone = await backup(old, recent);
        // A restore was taken from this one before retention deleted it.
        const restored = await backup(old, old);
        await db().restoreRun.create({
            data: {
                organizationId: organization.id,
                computeId: compute.id,
                artifactId: restored.artifact.id,
                status: "COMPLETED",
            },
        });
        // An Incremental needs its Full: the Full goes only after the Incremental did.
        const full = await backup(old, old);
        const incremental = await backup(old, old, full.artifact.id);

        const first = await pruneExpiredRecords(now);

        const left = async () => new Set((await db().backupRun.findMany({ select: { id: true } })).map(({ id }) => id));
        expect(first.backupRuns).toBe(4);
        expect(await left()).toEqual(
            new Set([recentFailure.id, stillRunning.id, kept.id, recentlyGone.id, restored.id, full.id]),
        );
        expect(
            await db().backupArtifact.count({ where: { id: { in: [gone.artifact.id, incremental.artifact.id] } } }),
        ).toBe(0);

        const second = await pruneExpiredRecords(now);

        expect(second.backupRuns).toBe(1);
        expect((await left()).has(full.id)).toBe(false);
    });
});

import {
    createPrismaTestContext,
    createTestOrganizationAndCompute,
    createTestProjectAndEnvironment,
} from "@/__tests__/prisma-test.utils";
import backupPolicyRemovalService from "@/server/backups/backup-policy-removal.service";

const mocks = vi.hoisted(() => ({ removePolicy: vi.fn(async () => undefined) }));
vi.mock("@/server/backups/backup-storage.service", () => ({ default: { removePolicy: mocks.removePolicy } }));

/** A deleted schedule on a person's own Storage Connection, which no other sweep lists. */
describe("Deleting a Backup schedule on own storage", () => {
    const ctx = createPrismaTestContext("backup-policy-removal");
    const db = () => ctx.getDataAccess().client;

    async function scheduleWithBackups() {
        const { organization, compute } = await createTestOrganizationAndCompute("backup-policy-removal");
        const { project, environment } = await createTestProjectAndEnvironment("Shop", organization.id, compute.id);
        const app = await db().app.create({
            data: {
                name: "db",
                projectId: project.id,
                environmentId: environment.id,
                appType: "POSTGRES",
                containerImageSource: "postgres:18-alpine",
            },
        });
        const storage = await db().objectStorageConnection.create({
            data: {
                organizationId: organization.id,
                name: "Own bucket",
                bucketName: "acme-backups",
                endpoint: "https://s3.example.com",
                region: "auto",
                encryptedAccessKeyId: "encrypted",
                encryptedSecretKey: "encrypted",
            },
        });
        const policy = await db().backupPolicy.create({
            data: {
                organizationId: organization.id,
                computeId: compute.id,
                environmentId: environment.id,
                appId: app.id,
                storageConnectionId: storage.id,
                name: "Nightly",
                kind: "DATABASE_LOGICAL",
                schedule: "0 2 * * *",
                encryptedRecoveryKey: "encrypted",
            },
        });
        // One finished, one still under way: a run has its Backup's row from its start.
        for (const status of ["COMPLETED", "RUNNING"] as const)
            await db().backupRun.create({
                data: {
                    organizationId: organization.id,
                    computeId: compute.id,
                    policyId: policy.id,
                    status,
                    artifact: {
                        create: { kind: "DATABASE_LOGICAL", codec: "NONE", objectKey: `${policy.id}/${status}` },
                    },
                },
            });
        return { id: policy.id, organizationId: organization.id, storageConnectionId: storage.id };
    }

    it("marks its Backups deleted, the one under way included, and clears its storage", async () => {
        const policy = await scheduleWithBackups();

        await expect(backupPolicyRemovalService.remove({ id: policy.id })).resolves.toBe(1);

        const runs = await db().backupRun.findMany({
            where: { policyId: policy.id },
            select: { status: true, artifact: { select: { deletedAt: true, deletionStatus: true } } },
            orderBy: { createdAt: "asc" },
        });
        const deleted = { deletedAt: expect.any(Date), deletionStatus: "COMPLETED" };
        expect(runs).toEqual([
            { status: "COMPLETED", artifact: deleted },
            { status: "CANCELLED", artifact: deleted },
        ]);
        expect(mocks.removePolicy.mock.calls).toEqual([[policy]]);
        // What the Backup under way still writes is cleared by the next day's round.
        await expect(backupPolicyRemovalService.clearOwnStorage()).resolves.toBe(1);
        expect(mocks.removePolicy.mock.calls).toEqual([[policy], [policy]]);
    });
});

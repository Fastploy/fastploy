import {
    createPrismaTestContext,
    createTestOrganizationAndCompute,
    createTestProjectAndEnvironment,
} from "@/__tests__/prisma-test.utils";
import { claimArtifactForDeletion } from "@/server/backups/backup-artifact-fence.utils";
import backupRunReconcilerService from "@/server/backups/backup-run-reconciler.service";

/** What a lost task or a worker that stopped mid-deletion leaves, and how the worker's minute tick recovers it. */
describe("recovery of Backups whose task never appeared, and of abandoned deletions", () => {
    const ctx = createPrismaTestContext("backup-missing-runner");
    const longAgo = new Date(Date.now() - 60 * 60_000);

    async function schedule() {
        const db = ctx.getDataAccess().client;
        const { organization, compute } = await createTestOrganizationAndCompute("recovery");
        const { project, environment } = await createTestProjectAndEnvironment("recovery", organization.id, compute.id);
        const app = await db.app.create({
            data: { name: "Postgres", appType: "POSTGRES", projectId: project.id, environmentId: environment.id },
        });
        const storage = await db.objectStorageConnection.create({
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
        const policy = await db.backupPolicy.create({
            data: {
                organizationId: organization.id,
                computeId: compute.id,
                environmentId: environment.id,
                appId: app.id,
                storageConnectionId: storage.id,
                name: "Daily",
                kind: "DATABASE_LOGICAL",
                schedule: "0 3 * * *",
                encryptedRecoveryKey: "test",
            },
        });
        const reserve = (updatedAt: Date) =>
            db.backupRun.create({
                data: {
                    organizationId: organization.id,
                    computeId: compute.id,
                    policyId: policy.id,
                    activeKey: policy.id,
                    status: "PENDING",
                    updatedAt,
                },
            });
        return { db, organization, compute, environment, policy, reserve };
    }

    it("frees the schedule of a reservation whose task never appeared, so the next Backup can reserve it", async () => {
        const { db, reserve } = await schedule();
        const stale = await reserve(longAgo);

        await backupRunReconcilerService.reconcileOpen();

        expect(await db.backupRun.findUniqueOrThrow({ where: { id: stale.id } })).toMatchObject({
            status: "FAILED",
            activeKey: null,
            errorCode: "RUNNER_MISSING",
        });
        await expect(reserve(new Date())).resolves.toMatchObject({ status: "PENDING" });
    });

    it("leaves a reservation alone while its Backup may still be starting", async () => {
        const { db, reserve } = await schedule();
        const starting = await reserve(new Date());

        await backupRunReconcilerService.reconcileOpen();

        expect(await db.backupRun.findUniqueOrThrow({ where: { id: starting.id } })).toMatchObject({
            status: "PENDING",
            activeKey: starting.activeKey,
        });
    });

    it("lets retention take over a deletion a stopped worker abandoned, but not one in progress", async () => {
        const { db, organization, compute, policy } = await schedule();
        const artifact = async (updatedAt: Date) => {
            const run = await db.backupRun.create({
                data: {
                    organizationId: organization.id,
                    computeId: compute.id,
                    policyId: policy.id,
                    status: "COMPLETED",
                },
            });
            return db.backupArtifact.create({
                data: { runId: run.id, kind: "DATABASE_LOGICAL", deletionStatus: "PENDING", updatedAt },
            });
        };
        const stale = await artifact(longAgo);
        const recent = await artifact(new Date());

        const claim = (id: string) => db.$transaction((tx) => claimArtifactForDeletion(tx, id));

        expect(await claim(stale.id)).toBe(true);
        expect(await claim(recent.id)).toBe(false);
        expect(await db.backupArtifact.findUniqueOrThrow({ where: { id: recent.id } })).toMatchObject({
            deletionStatus: "PENDING",
            deletedAt: null,
        });
    });
});

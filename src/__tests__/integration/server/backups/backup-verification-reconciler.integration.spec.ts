import {
    createPrismaTestContext,
    createTestOrganizationAndCompute,
    createTestProjectAndEnvironment,
} from "@/__tests__/prisma-test.utils";
import alertDetectionService from "@/server/alerts/alert-detection.service";
import backupVerificationLifecycleService from "@/server/backups/backup-verification-lifecycle.service";
import backupVerificationReconcilerService from "@/server/backups/backup-verification-reconciler.service";

describe("a Test restore compared with the one before it", () => {
    const ctx = createPrismaTestContext("backup-verification-reconciler");

    async function schedule() {
        const db = ctx.getDataAccess().client;
        const { organization, compute } = await createTestOrganizationAndCompute("verify");
        const { project, environment } = await createTestProjectAndEnvironment("verify", organization.id, compute.id);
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
        const policy = (name: string) =>
            db.backupPolicy.create({
                data: {
                    organizationId: organization.id,
                    computeId: compute.id,
                    environmentId: environment.id,
                    appId: app.id,
                    storageConnectionId: storage.id,
                    name,
                    kind: "DATABASE_LOGICAL",
                    schedule: "0 0 * * *",
                    encryptedRecoveryKey: "test",
                },
            });
        const nightly = await policy("Nightly");
        const other = await policy("Other");
        /** A Backup of `policyId` finished at `hour`, with a passed Test restore of `tables` tables when given. */
        const backup = async (policyId: string, hour: number, tables?: number, kind = "DATABASE_LOGICAL") => {
            const run = await db.backupRun.create({
                data: { organizationId: organization.id, computeId: compute.id, policyId, status: "COMPLETED" },
            });
            const artifact = await db.backupArtifact.create({
                data: { runId: run.id, kind, completedAt: new Date(Date.UTC(2026, 9, 1, hour)) },
            });
            const verification = await db.backupVerification.create({
                data:
                    tables === undefined
                        ? { artifactId: artifact.id, status: "RUNNING", activeKey: artifact.id }
                        : {
                              artifactId: artifact.id,
                              status: "COMPLETED",
                              restoreVerified: true,
                              tableCount: tables,
                              restoredSizeBytes: BigInt(1_000),
                          },
            });
            return { artifact, verification };
        };
        return { db, organization, compute, app, nightly, other, backup };
    }

    /** Finishes the task of a Test restore whose runner reported `tables` tables, and what else `reported` says. */
    async function finish(
        setup: Awaited<ReturnType<typeof schedule>>,
        current: { artifact: { id: string }; verification: { id: string } },
        tables: number,
        reported: Record<string, unknown> = {},
    ) {
        const log = JSON.stringify({
            version: 1,
            action: "VERIFY",
            status: "COMPLETED",
            runId: current.verification.id,
            artifactId: current.artifact.id,
            durationMs: 1_000,
            restoreVerified: true,
            restoredSizeBytes: 1_000,
            tableCount: tables,
            completedAt: "2026-10-02T00:00:00.000Z",
            ...reported,
        });
        const server = await setup.db.computeNode.create({
            data: {
                computeId: setup.compute.id,
                name: `server-${current.verification.id}`,
                status: "ACTIVE",
                identityPublicKey: `ed25519:${crypto.randomUUID()}`,
                sealingPublicKey: `age1${crypto.randomUUID()}`,
            },
        });
        const task = await setup.db.task.create({
            data: {
                id: `t${current.verification.id.replaceAll("-", "").slice(0, 12)}`,
                environmentId: "environment",
                source: `verify-${current.verification.id}`,
                serverId: server.id,
                payload: {},
                timeoutSeconds: 3_600,
                state: "SUCCEEDED",
                output: `${log}\n`,
                finishedAt: new Date(),
            },
        });
        await setup.db.backupVerification.update({
            where: { id: current.verification.id },
            data: { taskId: task.id },
        });
        await backupVerificationReconcilerService.reconcile(current.verification.id);
        const [verification, artifact] = await Promise.all([
            setup.db.backupVerification.findUniqueOrThrow({ where: { id: current.verification.id } }),
            setup.db.backupArtifact.findUniqueOrThrow({ where: { id: current.artifact.id } }),
        ]);
        return { verification, artifact };
    }

    it("fails a Backup with fewer tables than the schedule's newest older one, and leaves it unverified", async () => {
        const setup = await schedule();
        await setup.backup(setup.nightly.id, 1, 30);
        await setup.backup(setup.nightly.id, 2, 12);
        // Newer Backups, and another schedule's, are not the one before.
        await setup.backup(setup.nightly.id, 9, 5);
        await setup.backup(setup.other.id, 3, 40);
        const current = await setup.backup(setup.nightly.id, 4);

        const { verification, artifact } = await finish(setup, current, 10);

        expect(verification).toMatchObject({
            status: "FAILED",
            errorCode: "SHRANK_SINCE_PREVIOUS",
            errorMessage: expect.stringContaining(
                "This Backup has 10 tables; the one before it had 12. If you removed data on purpose",
            ),
            tableCount: 10,
            activeKey: null,
        });
        expect(artifact.lastVerifiedAt).toBeNull();
    });

    it("passes a Backup that kept its tables", async () => {
        const setup = await schedule();
        await setup.backup(setup.nightly.id, 1, 30);
        await setup.backup(setup.nightly.id, 2, 12);
        const current = await setup.backup(setup.nightly.id, 4);

        const { verification, artifact } = await finish(setup, current, 12);

        expect(verification).toMatchObject({ status: "COMPLETED", restoreVerified: true, errorCode: null });
        expect(artifact.lastVerifiedAt).toEqual(new Date("2026-10-02T00:00:00.000Z"));
    });

    it("fails an intended drop once, then compares with the smaller Backup and passes", async () => {
        const setup = await schedule();
        await setup.backup(setup.nightly.id, 1, 30);
        const dropped = await setup.backup(setup.nightly.id, 2);
        expect((await finish(setup, dropped, 20)).verification.status).toBe("FAILED");

        const next = await setup.backup(setup.nightly.id, 3);
        const { verification, artifact } = await finish(setup, next, 20);

        expect(verification).toMatchObject({ status: "COMPLETED", restoreVerified: true, errorCode: null });
        expect(artifact.lastVerifiedAt).not.toBeNull();
    });
    it("compares a Backup taken after a restore into the database only with Backups since that restore", async () => {
        const setup = await schedule();
        await setup.backup(setup.nightly.id, 1, 30);
        // The Backup a restore takes first ("Saved before restore") is of the same schedule.
        await setup.backup(setup.nightly.id, 2, 30);
        await setup.db.restoreRun.create({
            data: {
                organizationId: setup.organization.id,
                computeId: setup.compute.id,
                targetAppId: setup.app.id,
                status: "COMPLETED",
                finishedAt: new Date(Date.UTC(2026, 9, 1, 2, 30)),
            },
        });
        const restored = await setup.backup(setup.nightly.id, 3);

        const first = await finish(setup, restored, 12);
        expect(first.verification).toMatchObject({ status: "COMPLETED", restoreVerified: true, errorCode: null });

        // The next one compares with the Backup after the restore again.
        const next = await setup.backup(setup.nightly.id, 4);
        expect((await finish(setup, next, 10)).verification.errorCode).toBe("SHRANK_SINCE_PREVIOUS");
    });

    /** Ends the open try of a Test restore on a Server that could not start its containers. */
    async function breakDown(setup: Awaited<ReturnType<typeof schedule>>, id: string, attempt: number) {
        const server = await setup.db.computeNode.create({
            data: {
                computeId: setup.compute.id,
                name: `server-${attempt}`,
                status: "ACTIVE",
                identityPublicKey: `ed25519:${crypto.randomUUID()}`,
                sealingPublicKey: `age1${crypto.randomUUID()}`,
            },
        });
        const task = await setup.db.task.create({
            data: {
                id: `t00000000000${attempt}`,
                environmentId: "environment",
                source: `verify-${id}-${attempt}`,
                serverId: server.id,
                payload: {},
                timeoutSeconds: 3_600,
                state: "FAILED",
                error: "The sidecar database's container was not made: the image was not found.",
                finishedAt: new Date(),
            },
        });
        const handle = `throwaway-${attempt}`;
        await setup.db.backupVerification.update({
            where: { id },
            data: { status: "RUNNING", taskId: task.id, serverId: server.id, volumeHandle: handle, volumeBytes: 1 },
        });
        await backupVerificationReconcilerService.reconcile(id);
        const deletion = await setup.db.volumeDeletion.findFirst({ where: { handle, serverId: server.id } });
        const verification = await setup.db.backupVerification.findUniqueOrThrow({ where: { id } });
        return { verification, deletion };
    }

    it("tries a scheduled one its Server broke once more before it alerts, and one someone asked for not", async () => {
        vi.spyOn(console, "warn").mockImplementation(() => undefined);
        const setup = await schedule();
        const alerts = async () => {
            await alertDetectionService.checkBackups();
            return setup.db.alert.findMany({ where: { kind: "BACKUP_FAILED", subjectId: setup.nightly.id } });
        };
        const { verification } = await setup.backup(setup.nightly.id, 1);
        await setup.db.backupVerification.update({
            where: { id: verification.id },
            data: { trigger: "AFTER_BACKUP" },
        });

        const first = await breakDown(setup, verification.id, 1);
        expect(first.verification).toMatchObject({
            status: "PENDING",
            attempt: 2,
            taskId: null,
            serverId: null,
            errorCode: null,
        });
        expect(first.verification.volumeHandle).not.toBe("throwaway-1");
        expect(first.deletion).not.toBeNull();
        expect(await alerts()).toEqual([]);

        // The first try's failure, told again, ends no second one.
        const told = { id: verification.id, volumeHandle: "throwaway-1" };
        await expect(backupVerificationLifecycleService.fail(told, "SCHEDULE_FAILED", "Late.")).resolves.toBe(false);
        expect((await setup.db.backupVerification.findUniqueOrThrow({ where: { id: told.id } })).status).toBe(
            "PENDING",
        );

        const second = await breakDown(setup, verification.id, 2);
        expect(second.verification).toMatchObject({ status: "FAILED", attempt: 2, errorCode: "RUNNER_FAILED" });
        expect(second.deletion).not.toBeNull();
        const [alert] = await alerts();
        expect(alert?.detail).toBe(
            "The latest Backup could not be tested. The Server couldn't run the test restore: The sidecar database's container was not made: the image was not found.",
        );

        const asked = await setup.backup(setup.other.id, 2);
        const once = await breakDown(setup, asked.verification.id, 3);
        expect(once.verification).toMatchObject({ status: "FAILED", attempt: 1 });
    });

    it("keeps where a Continuous PostgreSQL Test restore's WAL replay stopped", async () => {
        const setup = await schedule();
        const current = await setup.backup(setup.nightly.id, 4, undefined, "POSTGRES_PHYSICAL_FULL");

        const { verification } = await finish(setup, current, 12, {
            action: "PHYSICAL_RESTORE",
            recoveredLsn: "0/3000148",
            recoveredAt: "2026-10-01T23:59:30.000Z",
        });

        expect(verification).toMatchObject({
            status: "COMPLETED",
            recoveredLsn: "0/3000148",
            recoveredAt: new Date("2026-10-01T23:59:30.000Z"),
        });
    });
});

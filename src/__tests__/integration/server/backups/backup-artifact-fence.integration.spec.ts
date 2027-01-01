import { setTimeout as delay } from "node:timers/promises";
import {
    createPrismaTestContext,
    createTestOrganizationAndCompute,
    createTestProjectAndEnvironment,
} from "@/__tests__/prisma-test.utils";
import {
    claimArtifactForDeletion,
    lockArtifactForUse,
    lockSourceAppForRestore,
} from "@/server/backups/backup-artifact-fence.utils";
import backupVerificationLifecycleService from "@/server/backups/backup-verification-lifecycle.service";

describe("the fence between retention and Backup readers", () => {
    const ctx = createPrismaTestContext("backup-artifact-fence");

    /** A physical chain: a Full Backup and an Incremental that needs it. */
    async function chain() {
        const db = ctx.getDataAccess().client;
        const { organization, compute } = await createTestOrganizationAndCompute("fence");
        const { project, environment } = await createTestProjectAndEnvironment("fence", organization.id, compute.id);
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
                name: "Physical",
                kind: "POSTGRES_PHYSICAL",
                schedule: "0 0 * * *",
                encryptedRecoveryKey: "test",
            },
        });
        const artifact = async (kind: string, parentArtifactId?: string) => {
            const run = await db.backupRun.create({
                data: {
                    organizationId: organization.id,
                    computeId: compute.id,
                    policyId: policy.id,
                    status: "COMPLETED",
                },
            });
            return db.backupArtifact.create({
                data: { runId: run.id, kind, parentArtifactId, completedAt: new Date() },
            });
        };
        const full = await artifact("POSTGRES_PHYSICAL_FULL");
        const incremental = await artifact("POSTGRES_PHYSICAL_INCREMENTAL", full.id);
        return { db, organization, compute, app, full, incremental };
    }

    const claim = (artifactId: string) =>
        ctx.getDataAccess().client.$transaction((tx) => claimArtifactForDeletion(tx, artifactId));

    it("refuses a verification of a Backup retention claimed, or of one built on it", async () => {
        const { full, incremental } = await chain();

        expect(await claim(full.id)).toBe(true);

        await expect(backupVerificationLifecycleService.create(crypto.randomUUID(), full.id, {})).rejects.toThrow(
            "being deleted",
        );
        await expect(
            backupVerificationLifecycleService.create(crypto.randomUUID(), incremental.id, {}),
        ).rejects.toThrow("being deleted");
    });

    it("does not claim a Backup a verification uses, or one that verification's Backup is built on", async () => {
        const { full, incremental } = await chain();

        await backupVerificationLifecycleService.create(crypto.randomUUID(), incremental.id, {});

        expect(await claim(incremental.id)).toBe(false);
        expect(await claim(full.id)).toBe(false);
    });

    it("does not claim a Backup an active Restore reads", async () => {
        const { db, organization, compute, app, full } = await chain();
        await db.restoreRun.create({
            data: {
                organizationId: organization.id,
                computeId: compute.id,
                artifactId: full.id,
                targetAppId: app.id,
                status: "PREPARING",
                activeTargetKey: `database:${app.id}`,
            },
        });

        expect(await claim(full.id)).toBe(false);
    });

    it("makes a claim wait for an admission in flight, then see what it recorded", async () => {
        const { db, full } = await chain();
        let admitted!: () => void;
        let commit!: () => void;
        const locked = new Promise<void>((resolve) => {
            admitted = resolve;
        });
        const committing = new Promise<void>((resolve) => {
            commit = resolve;
        });
        const admission = db.$transaction(async (tx) => {
            await lockArtifactForUse(tx, full.id);
            await tx.backupVerification.create({ data: { artifactId: full.id, activeKey: full.id } });
            admitted();
            await committing;
        });
        await locked;

        const claimed = claim(full.id);
        expect(await Promise.race([claimed.then(() => "claimed"), delay(500).then(() => "waiting")])).toBe("waiting");
        commit();
        await admission;

        expect(await claimed).toBe(false);
    });

    it("makes an admission wait for a claim in flight, then refuse the claimed Backup", async () => {
        const { db, incremental, full } = await chain();
        let claimed!: () => void;
        let commit!: () => void;
        const locked = new Promise<void>((resolve) => {
            claimed = resolve;
        });
        const committing = new Promise<void>((resolve) => {
            commit = resolve;
        });
        const retention = db.$transaction(async (tx) => {
            expect(await claimArtifactForDeletion(tx, full.id)).toBe(true);
            claimed();
            await committing;
        });
        await locked;

        const admission = backupVerificationLifecycleService.create(crypto.randomUUID(), incremental.id, {});
        const settled = admission.then(
            () => "admitted",
            () => "refused",
        );
        expect(await Promise.race([settled, delay(500).then(() => "waiting")])).toBe("waiting");
        commit();
        await retention;

        expect(await settled).toBe("refused");
        expect(await db.backupVerification.count()).toBe(0);
    });

    it("refuses a Restore from a Backup of an App being deleted, and makes deletion wait for one in flight", async () => {
        const { db, app, full } = await chain();
        const admit = () => db.$transaction((tx) => lockSourceAppForRestore(tx, full.id));

        await expect(admit()).resolves.toBeUndefined();

        let commit!: () => void;
        let locked!: () => void;
        const held = new Promise<void>((resolve) => {
            locked = resolve;
        });
        const admission = db.$transaction(async (tx) => {
            await lockSourceAppForRestore(tx, full.id);
            locked();
            await new Promise<void>((resolve) => {
                commit = resolve;
            });
        });
        await held;
        const deletion = db.app.update({ where: { id: app.id }, data: { deletionStatus: "PENDING" } });
        expect(await Promise.race([deletion.then(() => "marked"), delay(500).then(() => "waiting")])).toBe("waiting");
        commit();
        await admission;
        await deletion;

        await expect(admit()).rejects.toThrow("being deleted");
    });

    it("protects WAL when a restore starts between retention planning and deletion", async () => {
        const { default: retention } = await import("@/server/backups/backup-retention.service");
        const { default: storage } = await import("@/server/backups/backup-storage.service");
        const { CryptoUtils } = await import("@/server/utils/crypto.utils");
        const { db, organization, compute, app, full, incremental } = await chain();
        const { policyId } = await db.backupRun.findUniqueOrThrow({ where: { id: full.runId } });
        await db.backupPolicy.update({
            where: { id: policyId },
            data: { databaseEngine: "POSTGRESQL", retentionMode: "COUNT", retentionCount: 1 },
        });
        await db.backupArtifact.update({
            where: { id: full.id },
            data: {
                timelineId: "1",
                walGeneration: 1,
                walStart: "0/3000000",
                walEnd: "0/3100000",
                completedAt: new Date("2026-07-01"),
            },
        });
        await db.backupArtifact.update({
            where: { id: incremental.id },
            data: {
                kind: "POSTGRES_PHYSICAL_FULL",
                parentArtifactId: null,
                timelineId: "1",
                walGeneration: 1,
                walStart: "0/4000000",
                completedAt: new Date("2026-07-02"),
            },
        });
        const run = await db.backupRun.create({
            data: { organizationId: organization.id, computeId: compute.id, policyId, status: "COMPLETED" },
        });
        await db.backupArtifact.create({
            data: {
                runId: run.id,
                kind: "POSTGRES_PHYSICAL_FULL",
                timelineId: "1",
                walGeneration: 1,
                walStart: "0/5000000",
                completedAt: new Date("2026-07-03"),
            },
        });
        const remove = vi.spyOn(storage, "removeRun").mockResolvedValue(undefined);
        const trim = vi.spyOn(storage, "removeWal").mockResolvedValue(0);
        vi.spyOn(CryptoUtils, "decrypt").mockReturnValue("test");
        onTestFinished(() => {
            vi.restoreAllMocks();
        });
        const listing = db.backupArtifact.findMany.bind(db.backupArtifact);
        const reader: {
            findMany: (...args: Parameters<typeof listing>) => Promise<Awaited<ReturnType<typeof listing>>>;
        } = db.backupArtifact;
        vi.spyOn(reader, "findMany").mockImplementationOnce(async (args) => {
            const plan = await listing(args);
            await db.$transaction(async (tx) => {
                await lockArtifactForUse(tx, full.id);
                await tx.restoreRun.create({
                    data: {
                        organizationId: organization.id,
                        computeId: compute.id,
                        artifactId: full.id,
                        targetAppId: app.id,
                        status: "PREPARING",
                        recoveryMode: "POINT_IN_TIME",
                        activeTargetKey: `database:${app.id}`,
                    },
                });
            });
            return plan;
        });
        await retention.enforce(policyId);
        expect(await db.restoreRun.count()).toBe(1);
        expect(remove).toHaveBeenCalledTimes(1);
        expect(remove).toHaveBeenCalledWith(expect.anything(), incremental.runId);
        expect(trim).not.toHaveBeenCalled();
    });

    it("keeps recovery points when Stop commits between planning retention and claiming a Backup", async () => {
        const { db, app, incremental } = await chain();
        await db.app.update({ where: { id: app.id }, data: { desiredState: "STOPPED", stoppedAt: new Date() } });
        expect(await claim(incremental.id)).toBe(false);
        expect(await db.backupArtifact.findUniqueOrThrow({ where: { id: incremental.id } })).toMatchObject({
            deletedAt: null,
            deletionStatus: null,
        });
        await db.app.update({ where: { id: app.id }, data: { desiredState: "RUNNING", stoppedAt: null } });
        expect(await claim(incremental.id)).toBe(true);
    });

    it("resumes a Test restore missed at Backup completion", async () => {
        const { default: backupTasks } = await import("@/worker/jobs/backup-tasks.service");
        const { db, full, incremental } = await chain();
        const { policyId } = await db.backupRun.findUniqueOrThrow({ where: { id: full.runId } });
        await db.backupPolicy.update({
            where: { id: policyId },
            data: { verificationMode: "AFTER_BACKUP", databaseEngine: "POSTGRESQL" },
        });
        await db.backupArtifact.update({
            where: { id: full.id },
            data: { completedAt: new Date(Date.now() - 3600000) },
        });
        await backupTasks.reconcileOpen();
        const create = (id: string) =>
            backupVerificationLifecycleService.create(crypto.randomUUID(), id, { trigger: "AFTER_BACKUP" });
        const [first, second] = await Promise.all([create(incremental.id), create(incremental.id)]);
        expect(first.id).toBe(second.id);
        await create(full.id);
        expect(await db.backupVerification.count({ where: { artifactId: incremental.id } })).toBe(1);
    });
});

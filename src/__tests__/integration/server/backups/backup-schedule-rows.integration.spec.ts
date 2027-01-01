import {
    createPrismaTestContext,
    createTestOrganizationAndCompute,
    createTestProjectAndEnvironment,
} from "@/__tests__/prisma-test.utils";
import alertDetectionService from "@/server/alerts/alert-detection.service";
import backupCatalogService, { appBackupsService } from "@/server/backups/backup-catalog.service";
import backupExecutionService from "@/server/backups/backup-execution.service";
import backupPolicyService from "@/server/backups/backup-policy.service";
import rolloutService from "@/server/runtime/rollout.service";

/** The Backups page's schedules: how the latest Backup went and when the next one runs. */
describe("Backup schedule rows", () => {
    const ctx = createPrismaTestContext("backup-schedule-rows");
    const db = () => ctx.getDataAccess().client;
    const now = new Date("2026-12-13T05:30:00Z");

    async function schedules() {
        const { organization, compute } = await createTestOrganizationAndCompute("backup-schedule-rows");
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
                name: "Fastploy Backups",
                bucketName: "fastploy-backups",
                endpoint: "https://r2.example.com",
                region: "auto",
                encryptedAccessKeyId: "encrypted",
                encryptedSecretKey: "encrypted",
                managed: true,
            },
        });
        const policy = (name: string, data: { enabled?: boolean; deletedAt?: Date } = {}) =>
            db().backupPolicy.create({
                data: {
                    organizationId: organization.id,
                    computeId: compute.id,
                    environmentId: environment.id,
                    appId: app.id,
                    storageConnectionId: storage.id,
                    name,
                    kind: "DATABASE_LOGICAL",
                    schedule: "0 2 * * *",
                    encryptedRecoveryKey: "encrypted",
                    ...data,
                },
            });
        const nightly = await policy("Nightly");
        await db().backupRun.createMany({
            data: [
                { createdAt: new Date("2026-12-12T02:00:00Z"), status: "COMPLETED" },
                { createdAt: new Date("2026-12-13T02:00:00Z"), status: "FAILED", errorMessage: "disk full" },
            ].map((run) => ({ ...run, organizationId: organization.id, computeId: compute.id, policyId: nightly.id })),
        });
        await policy("Paused", { enabled: false });
        await policy("Deleted", { deletedAt: new Date("2026-12-12T00:00:00Z") });
        return { organizationId: organization.id, appId: app.id };
    }

    async function database() {
        const { organizationId, appId } = await schedules();
        const policy = await db().backupPolicy.findFirstOrThrow({ where: { appId, name: "Nightly" } });
        await db().backupPolicy.update({
            where: { id: policy.id },
            data: { databaseEngine: "POSTGRESQL", databaseVersion: "18", createdAt: new Date("2026-12-01T00:00:00Z") },
        });
        await db().appDeployment.create({
            data: {
                id: "first",
                appId,
                status: "APPLIED",
                trigger: "MANUAL",
                forceBuild: false,
                createdAt: new Date("2026-12-01T00:00:00Z"),
            },
        });
        return { organizationId, appId, policy };
    }

    it("pauses the next database Backup on both pages without disabling its schedule", async () => {
        const { appId, organizationId } = await database();
        await rolloutService.stopAll(appId, { appStopped: true });
        const rows = await backupCatalogService.getRows(organizationId, now);
        const [schedule] = await backupPolicyService.getForApp(
            organizationId,
            await db().app.findUniqueOrThrow({ where: { id: appId } }),
            now,
        );
        expect(rows.find((row) => row.name === "Nightly")).toMatchObject({
            enabled: true,
            databaseStopped: true,
            nextRunAt: undefined,
        });
        expect(schedule).toMatchObject({ enabled: true, databaseStopped: true, nextRunAt: null });
        const list = await appBackupsService.list(organizationId, appId);
        expect(list.schedules.find((row) => row.name === "Nightly")).toMatchObject({
            enabled: true,
            databaseStopped: true,
        });
        await alertDetectionService.checkBackups(now);
        expect(await db().alert.count({ where: { kind: "BACKUP_FAILED", resolvedAt: null } })).toBe(1);
        await db().app.update({ where: { id: appId }, data: { desiredState: "RUNNING", stoppedAt: null } });
        const resumed = await backupCatalogService.getRows(organizationId, now);
        expect(resumed.find((row) => row.name === "Nightly")?.nextRunAt).toBe("2026-12-14T02:00:00.000Z");
        expect(resumed.find((row) => row.name === "Paused")?.nextRunAt).toBeUndefined();
    });

    it("leaves a missed slot free while stopped, even when a scheduled callback already started", async () => {
        const { appId, organizationId, policy } = await database();
        await rolloutService.stopAll(appId, { appStopped: true });
        await expect(backupExecutionService.startScheduled(organizationId, policy.id, now)).resolves.toBeUndefined();
        await expect(backupExecutionService.startManual(organizationId, policy.id)).rejects.toThrow(
            "Start the database",
        );
        expect(await db().backupRun.count({ where: { policyId: policy.id } })).toBe(2);
    });

    it("suppresses overdue Alerts only for an intentional stop", async () => {
        const { appId, policy } = await database();
        await db().backupRun.deleteMany({ where: { policyId: policy.id } });
        const check = async (at = "2026-12-14T12:00:00Z") => {
            await alertDetectionService.checkBackups(new Date(at));
            return db().alert.count({ where: { subjectId: policy.id, kind: "BACKUP_OVERDUE", resolvedAt: null } });
        };
        expect(await check()).toBe(1);
        await rolloutService.stopAll(appId, { appStopped: true });
        expect(await check()).toBe(0);
        await db().app.update({ where: { id: appId }, data: { desiredState: "RUNNING", stoppedAt: null } });
        await db().rollout.create({
            data: {
                appId,
                deploymentId: "first",
                strategy: "RECREATE",
                replicas: 1,
                startedAt: new Date("2026-12-14T11:59:55Z"),
                progressDeadlineSeconds: 300,
                drainSeconds: 5,
                minReadySeconds: 0,
            },
        });
        expect(await check()).toBe(0);
        expect(await check("2026-12-14T12:03:00Z")).toBe(1);
    });

    it.each(["PENDING", "RUNNING"])(
        "refuses Stop during a %s database Backup without cancelling deployments",
        async (status) => {
            const { appId, organizationId, policy } = await database();
            await db().appDeployment.create({
                data: { id: "waiting", appId, status: "PENDING", trigger: "MANUAL", forceBuild: false },
            });
            await db().backupRun.create({
                data: {
                    policyId: policy.id,
                    organizationId,
                    computeId: policy.computeId,
                    status,
                    activeKey: policy.id,
                },
            });
            await expect(rolloutService.stopAll(appId, { appStopped: true })).rejects.toThrow("Backup");
            expect(await db().app.findUniqueOrThrow({ where: { id: appId } })).toMatchObject({
                desiredState: "RUNNING",
                stoppedAt: null,
            });
            expect(await db().appDeployment.findUniqueOrThrow({ where: { id: "waiting" } })).toMatchObject({
                status: "PENDING",
            });
        },
    );

    it("says when an enabled schedule backs up next, in UTC, and how its latest Backup went", async () => {
        const rows = await backupCatalogService.getRows((await schedules()).organizationId, now);
        const byName = new Map(rows.map((row) => [row.name, row]));

        expect(byName.get("Nightly")).toMatchObject({
            nextRunAt: "2026-12-14T02:00:00.000Z",
            runs: [
                { status: "FAILED", createdAt: "2026-12-13T02:00:00.000Z", errorMessage: "disk full" },
                { status: "COMPLETED", createdAt: "2026-12-12T02:00:00.000Z" },
            ],
        });
        expect(byName.get("Paused")?.nextRunAt).toBeUndefined();
        expect(byName.get("Deleted")?.nextRunAt).toBeUndefined();
    });

    it("gives an App's schedules their latest Backup and next run, and a paused one no next run", async () => {
        const { organizationId, appId } = await schedules();
        const schedulesOfApp = await backupPolicyService.getForApp(
            organizationId,
            await db().app.findUniqueOrThrow({ where: { id: appId } }),
            now,
        );

        expect(schedulesOfApp.map(({ name, lastRun, nextRunAt }) => ({ name, lastRun, nextRunAt }))).toEqual([
            {
                name: "Nightly",
                lastRun: { status: "FAILED", createdAt: new Date("2026-12-13T02:00:00Z"), finishedAt: null },
                nextRunAt: new Date("2026-12-14T02:00:00Z"),
            },
            { name: "Paused", lastRun: null, nextRunAt: null },
        ]);
    });

    it("gives the canvas each database's enabled schedules and when each last finished a Backup", async () => {
        const { organizationId, appId } = await schedules();
        const nightly = await db().backupPolicy.findFirstOrThrow({ where: { appId, name: "Nightly" } });
        await db().backupRun.createMany({
            data: [
                { createdAt: new Date("2026-12-11T02:00:00Z"), finishedAt: new Date("2026-12-11T02:04:00Z") },
                { createdAt: new Date("2026-12-10T02:00:00Z"), finishedAt: new Date("2026-12-10T02:03:00Z") },
            ].map((run) => ({
                ...run,
                status: "COMPLETED" as const,
                organizationId,
                computeId: nightly.computeId,
                policyId: nightly.id,
            })),
        });
        const backups = await backupPolicyService.getLastBackups(organizationId, [appId]);

        // The completed run of the 12th never says when it finished: the 11th's is the last finished Backup.
        expect(backups).toEqual([
            expect.objectContaining({
                appId,
                kind: "DATABASE_LOGICAL",
                schedule: "0 2 * * *",
                lastBackupAt: new Date("2026-12-11T02:04:00Z"),
            }),
        ]);
        expect(await backupPolicyService.getLastBackups(organizationId, [])).toEqual([]);
    });
    it("says what keeps each Backup past the schedule's count, from the restores and Test restores using it", async () => {
        const { organizationId, appId } = await schedules();
        const nightly = await db().backupPolicy.findFirstOrThrow({ where: { appId, name: "Nightly" } });
        const { computeId, environmentId, storageConnectionId } = nightly;
        const kept = await db().backupPolicy.create({
            data: {
                organizationId,
                computeId,
                environmentId,
                appId,
                storageConnectionId,
                name: "Kept",
                kind: "DATABASE_LOGICAL",
                databaseEngine: "POSTGRESQL",
                schedule: "0 3 * * *",
                retentionCount: 1,
                encryptedRecoveryKey: "encrypted",
            },
        });
        const backup = async (name: string, day: number) => {
            const completedAt = new Date(`2026-12-${day}T03:00:00Z`);
            const run = await db().backupRun.create({
                data: {
                    organizationId,
                    computeId,
                    policyId: kept.id,
                    status: "COMPLETED",
                    createdAt: completedAt,
                    artifact: { create: { kind: "DATABASE_LOGICAL", objectKey: name, completedAt } },
                },
                include: { artifact: true },
            });
            return run.artifact?.id ?? "";
        };
        await backup("newest", 13);
        const testing = await backup("testing", 12);
        const emptied = await backup("emptied", 11);
        const restored = await backup("restored", 10);
        await db().backupVerification.create({ data: { artifactId: testing, activeKey: testing, status: "RUNNING" } });
        await db().restoreRun.createMany({
            data: [
                { artifactId: emptied, status: "FAILED", databaseEmptied: true, targetAppId: appId },
                { artifactId: restored, status: "COMPLETED", targetAppId: appId },
            ].map((restore) => ({ ...restore, organizationId, computeId })),
        });

        const rows = await backupCatalogService.getRows(organizationId, now);

        const row = rows.find(({ name }) => name === "Kept");
        expect(row?.runs.map(({ artifact }) => [artifact?.id, artifact?.pastRetention])).toEqual([
            [expect.any(String), undefined],
            [testing, "IN_USE"],
            [emptied, "IN_USE"],
            [restored, "DUE"],
        ]);
    });
});

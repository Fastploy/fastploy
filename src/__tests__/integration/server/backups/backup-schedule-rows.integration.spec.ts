import {
    createPrismaTestContext,
    createTestOrganizationAndCompute,
    createTestProjectAndEnvironment,
} from "@/__tests__/prisma-test.utils";
import backupCatalogService from "@/server/backups/backup-catalog.service";
import backupPolicyService from "@/server/backups/backup-policy.service";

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
        const schedulesOfApp = await backupPolicyService.getForApp(organizationId, appId, now);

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

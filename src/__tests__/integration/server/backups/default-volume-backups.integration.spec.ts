import {
    createPrismaTestContext,
    createTestOrganizationAndCompute,
    createTestProjectAndEnvironment,
} from "@/__tests__/prisma-test.utils";
import backupPolicyService from "@/server/backups/backup-policy.service";
import fastployBackupsService from "@/server/connections/fastploy-backups.service";
import { EnvVarUtils } from "@/server/utils/env-var.utils";
import { getPostgresAppTemplate } from "@/shared/templates/databases/postgres.template";

/**
 * Every database is backed up by default: by its database Backups where an enabled schedule covers it, else by a
 * Volume Backup of its data Volume, which goes once a database Backup schedule covers it unless a person made or
 * edited it.
 */
describe("Default Volume Backups of databases", () => {
    const ctx = createPrismaTestContext("default-volume-backups");
    const db = () => ctx.getDataAccess().client;

    /** A database with its data Volume, PostgreSQL 16 unless asked for. */
    async function database(
        type: "PRODUCTION" | "STAGING",
        source = { appType: "POSTGRES", containerImageSource: "postgres:16-alpine" },
    ) {
        const { organization, compute } = await createTestOrganizationAndCompute("default-volume-backups");
        const { project, environment } = await createTestProjectAndEnvironment("Shop", organization.id, compute.id);
        await db().environment.update({ where: { id: environment.id }, data: { type } });
        const app = await db().app.create({
            data: {
                name: "db",
                projectId: project.id,
                environmentId: environment.id,
                ...source,
                encryptedVariables: EnvVarUtils.encrypt(EnvVarUtils.parse("POSTGRES_PASSWORD=secret")),
                appPorts: { create: [{ port: 5432 }] },
            },
        });
        const volume = await db().appVolume.create({
            data: { appId: app.id, containerMountPath: "/var/lib/postgresql/data", size: 1024 },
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
        vi.spyOn(fastployBackupsService, "ensure").mockImplementation((organizationId) =>
            db().objectStorageConnection.findFirstOrThrow({ where: { organizationId } }),
        );
        vi.spyOn(fastployBackupsService, "available").mockReturnValue(true);
        return { organizationId: organization.id, computeId: compute.id, app, volume, storage };
    }

    type Database = Awaited<ReturnType<typeof database>>;

    afterEach(() => vi.restoreAllMocks());

    const volumeBackups = (volumeId: string) =>
        db().backupPolicy.findMany({ where: { volumeId, kind: "VOLUME", deletedAt: null } });

    const databaseSchedule = ({ organizationId, app, storage }: Database, enabled: boolean) =>
        backupPolicyService.save(organizationId, {
            appId: app.id,
            storageConnectionId: storage.id,
            name: "db nightly",
            kind: "DATABASE_LOGICAL",
            enabled,
            schedule: "0 2 * * *",
            retentionMode: "COUNT",
            retentionCount: 7,
        });

    it("backs a staging database without a database Backup schedule up by a Volume Backup of its data", async () => {
        const staging = await database("STAGING");

        await backupPolicyService.backUpByDefault(staging.organizationId, staging.app.id);

        expect(await volumeBackups(staging.volume.id)).toEqual([
            expect.objectContaining({ name: "db /var/lib/postgresql/data backups", enabled: true, byDefault: true }),
        ]);
    });

    it("gives a Production database its database Backups and no Volume Backup", async () => {
        const production = await database("PRODUCTION");

        await backupPolicyService.backUpByDefault(production.organizationId, production.app.id);

        expect(await volumeBackups(production.volume.id)).toEqual([]);
        expect(await db().backupPolicy.count({ where: { appId: production.app.id, kind: "DATABASE_LOGICAL" } })).toBe(
            1,
        );
    });

    describe("continuous Backups of Production PostgreSQL", () => {
        const PG_18 = { appType: "POSTGRES", containerImageSource: "ghcr.io/fastploy/postgres:18.6" };
        const schedules = (appId: string) =>
            db().backupPolicy.findMany({
                where: { appId, kind: { not: "VOLUME" } },
                orderBy: { createdAt: "asc" },
                select: { id: true, kind: true, enabled: true, walUpload: true, storageConnectionId: true },
            });
        const withStreamSettings = (appId: string) =>
            db().app.update({
                where: { id: appId },
                data: { startCommand: getPostgresAppTemplate().appModel.startCommand },
            });

        it("start beside the daily ones, once, and stay off for whoever turned them off", async () => {
            const production = await database("PRODUCTION", PG_18);
            await withStreamSettings(production.app.id);

            await backupPolicyService.backUpByDefault(production.organizationId, production.app.id);
            await backupPolicyService.backUpMissingDefaults();

            const [daily, continuous, ...more] = await schedules(production.app.id);
            expect(more).toEqual([]);
            expect(daily).toMatchObject({ kind: "DATABASE_LOGICAL", enabled: true });
            expect(continuous).toMatchObject({
                kind: "POSTGRES_PHYSICAL",
                enabled: true,
                walUpload: "EVERY_MINUTE",
                storageConnectionId: daily?.storageConnectionId,
            });

            if (!continuous) throw new Error("a continuous schedule");
            await backupPolicyService.delete(production.organizationId, continuous.id);
            await backupPolicyService.backUpMissingDefaults();
            expect((await schedules(production.app.id)).filter(({ enabled }) => enabled)).toHaveLength(1);
        });

        it("are added to one that only had daily ones, and its fastploy.yaml keeps the daily one", async () => {
            const production = await database("PRODUCTION", PG_18);
            await withStreamSettings(production.app.id);
            await databaseSchedule(production, true);
            await backupPolicyService.backUpMissingDefaults();
            expect((await schedules(production.app.id)).map(({ kind }) => kind)).toEqual([
                "DATABASE_LOGICAL",
                "POSTGRES_PHYSICAL",
            ]);
        });

        it.each([
            ["on staging", "STAGING", PG_18, true, true],
            ["before version 17", "PRODUCTION", { ...PG_18, containerImageSource: "postgres:16" }, true, true],
            ["whose settings don't bound the WAL it keeps", "PRODUCTION", PG_18, false, true],
            ["whose daily Backups a person turned off", "PRODUCTION", PG_18, true, false],
        ] as const)("don't start for a database %s", async (_, type, source, bounded, enabled) => {
            const saved = await database(type, source);
            if (bounded) await withStreamSettings(saved.app.id);
            await databaseSchedule(saved, enabled);
            await backupPolicyService.backUpByDefault(saved.organizationId, saved.app.id);
            await backupPolicyService.backUpMissingDefaults();
            expect((await schedules(saved.app.id)).map(({ kind }) => kind)).toEqual(["DATABASE_LOGICAL"]);
        });
    });

    it("removes the default Volume Backup once a database Backup schedule is enabled, saved on or turned on", async () => {
        const saved = await database("STAGING");
        await backupPolicyService.backUpByDefault(saved.organizationId, saved.app.id);
        await databaseSchedule(saved, true);
        expect(await volumeBackups(saved.volume.id)).toEqual([]);

        const turnedOn = await database("STAGING");
        await backupPolicyService.backUpByDefault(turnedOn.organizationId, turnedOn.app.id);
        const off = await databaseSchedule(turnedOn, false);
        expect(await volumeBackups(turnedOn.volume.id)).toHaveLength(1);
        await backupPolicyService.setEnabled(turnedOn.organizationId, off.id, true);
        expect(await volumeBackups(turnedOn.volume.id)).toEqual([]);
    });

    it("keeps a Volume Backup a person edited when a database Backup schedule is enabled", async () => {
        const staging = await database("STAGING");
        await backupPolicyService.backUpByDefault(staging.organizationId, staging.app.id);
        const [made] = await volumeBackups(staging.volume.id);
        if (!made) throw new Error("a default Volume Backup");
        await backupPolicyService.save(staging.organizationId, {
            id: made.id,
            appId: staging.app.id,
            volumeId: staging.volume.id,
            storageConnectionId: staging.storage.id,
            name: made.name,
            kind: "VOLUME",
            enabled: true,
            schedule: "0 1 * * *",
            retentionMode: "TIME",
            retentionDays: 14,
        });

        await databaseSchedule(staging, true);

        expect(await volumeBackups(staging.volume.id)).toEqual([
            expect.objectContaining({ id: made.id, schedule: "0 1 * * *", byDefault: false }),
        ]);
    });

    const REDIS = { appType: "REDIS", containerImageSource: "redis:8" };
    const POSTGRES_18 = { appType: "POSTGRES", containerImageSource: "postgres:18-alpine" };

    const schedules = (appId: string) =>
        db().backupPolicy.findMany({
            where: { appId, deletedAt: null },
            orderBy: { kind: "asc" },
            select: { id: true, kind: true, enabled: true },
        });

    it.each([
        ["PostgreSQL 16", undefined, ["DATABASE_LOGICAL"]],
        ["PostgreSQL 18", POSTGRES_18, ["DATABASE_LOGICAL"]],
        ["Redis", REDIS, ["VOLUME"]],
    ] as const)(
        "gives a %s database no schedule again after a person deleted its own",
        async (_name, source, kinds) => {
            const { organizationId, app, volume } = await database("PRODUCTION", source);
            await backupPolicyService.backUpByDefault(organizationId, app.id);
            const made = await schedules(app.id);
            expect(made.map(({ kind }) => kind)).toEqual(kinds);

            for (const { id } of made) {
                await backupPolicyService.delete(organizationId, id);
                await backupPolicyService.backUpMissingDefaults();
            }
            // Its Volume's Server answers that it made the image.
            await backupPolicyService.backUpVolumeByDefault(organizationId, volume.id);

            expect(await schedules(app.id)).toEqual([]);
        },
    );

    it("gives a database no other schedule after a person turned its own off", async () => {
        const { organizationId, app } = await database("PRODUCTION", POSTGRES_18);
        await backupPolicyService.backUpByDefault(organizationId, app.id);
        const made = await schedules(app.id);
        for (const { id } of made) await backupPolicyService.setEnabled(organizationId, id, false);

        await backupPolicyService.backUpMissingDefaults();

        expect(await schedules(app.id)).toEqual(made.map((schedule) => ({ ...schedule, enabled: false })));
    });

    it("adds no Continuous Backups by default, also to a database upgraded to a version that has them", async () => {
        const upgraded = await database("PRODUCTION");
        await backupPolicyService.backUpMissingDefaults();
        // A major upgrade to a version that has them.
        await db().app.updateMany({ data: POSTGRES_18 });

        await backupPolicyService.backUpMissingDefaults();

        expect((await schedules(upgraded.app.id)).map(({ kind }) => kind)).toEqual(["DATABASE_LOGICAL"]);
    });

    it("removes, on its maintenance pass, the default Volume Backups that a database Backup schedule covers", async () => {
        const staging = await database("STAGING");
        await backupPolicyService.backUpByDefault(staging.organizationId, staging.app.id);
        await db().backupPolicy.create({
            data: {
                organizationId: staging.organizationId,
                computeId: staging.computeId,
                environmentId: staging.app.environmentId,
                appId: staging.app.id,
                storageConnectionId: staging.storage.id,
                name: "db nightly",
                kind: "DATABASE_LOGICAL",
                schedule: "0 2 * * *",
                encryptedRecoveryKey: "encrypted",
            },
        });

        await backupPolicyService.backUpMissingDefaults();

        expect(await volumeBackups(staging.volume.id)).toEqual([]);
    });
});

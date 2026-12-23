import {
    createPrismaTestContext,
    createTestOrganizationAndCompute,
    createTestProjectAndEnvironment,
} from "@/__tests__/prisma-test.utils";
import backupPolicyService from "@/server/backups/backup-policy.service";
import backupStorageService from "@/server/backups/backup-storage.service";
import fastployBackupsService from "@/server/connections/fastploy-backups.service";

/**
 * A preview's Volume gets no default Backup, and one it has goes with its Backups. What is no preview, and every
 * schedule a person made or saved, keeps its own: an Environment that takes App previews is a persistent one.
 */
describe("Volume Backups of previews", () => {
    const ctx = createPrismaTestContext("preview-volume-backups");
    const db = () => ctx.getDataAccess().client;

    /**
     * Each with one Volume: an App in Production, one in Staging, which is also where the Production App's previews
     * run, a pull request's preview of it there, and an App and a database of an Environment Preview.
     */
    async function seed() {
        const { organization, compute } = await createTestOrganizationAndCompute("preview-backups");
        const { project, environment } = await createTestProjectAndEnvironment("Shop", organization.id, compute.id);
        const environmentOf = (name: string, type: string) =>
            db().environment.create({
                data: {
                    id: crypto.randomUUID(),
                    organizationId: organization.id,
                    projectId: project.id,
                    computeId: compute.id,
                    name,
                    slug: name.toLowerCase(),
                    type,
                },
            });
        const staging = await environmentOf("Staging", "STAGING");
        const pullRequest = await environmentOf("PR", "PREVIEW");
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
        const app = async (name: string, environmentId: string, data = {}) => {
            const { id, appVolumes } = await db().app.create({
                data: {
                    name,
                    projectId: project.id,
                    environmentId,
                    appVolumes: { create: { containerMountPath: "/data", size: 1024 } },
                    ...data,
                },
                include: { appVolumes: true },
            });
            return { id, environmentId, volumeId: appVolumes.map((volume) => volume.id).join() };
        };
        const production = await app("web", environment.id, { previewEnvironmentId: staging.id });
        const apps = {
            production,
            staging: await app("api", staging.id),
            appPreview: await app("web · PR #7", staging.id, {
                previewSourceAppId: production.id,
                previewPullRequest: 7,
            }),
            environmentPreview: await app("worker", pullRequest.id),
            previewDatabase: await app("db", pullRequest.id, {
                appType: "POSTGRES",
                containerImageSource: "postgres:18-alpine",
            }),
        };
        vi.spyOn(fastployBackupsService, "ensure").mockResolvedValue(storage);
        vi.spyOn(fastployBackupsService, "available").mockReturnValue(true);
        const removeStored = vi.spyOn(backupStorageService, "removePolicy").mockResolvedValue(undefined as never);

        /** A schedule of the App's Volume that already made a Backup; answers the schedule's ID. */
        const schedule = async (of: (typeof apps)[keyof typeof apps], byDefault: boolean, trigger = "SCHEDULED") => {
            const policy = await db().backupPolicy.create({
                data: {
                    organizationId: organization.id,
                    computeId: compute.id,
                    environmentId: of.environmentId,
                    appId: of.id,
                    volumeId: of.volumeId,
                    storageConnectionId: storage.id,
                    name: "files",
                    kind: "VOLUME",
                    schedule: "0 3 * * *",
                    encryptedRecoveryKey: "encrypted",
                    byDefault,
                    runs: {
                        create: {
                            organizationId: organization.id,
                            computeId: compute.id,
                            status: "COMPLETED",
                            trigger,
                            finishedAt: new Date(),
                            artifact: { create: { kind: "VOLUME", completedAt: new Date() } },
                        },
                    },
                },
            });
            return policy.id;
        };
        return { organizationId: organization.id, storageId: storage.id, apps, schedule, removeStored };
    }

    afterEach(() => vi.restoreAllMocks());

    /** The names of the Apps whose Volume has a schedule. */
    const backedUp = async () => {
        const policies = await db().backupPolicy.findMany({
            where: { kind: "VOLUME", deletedAt: null },
            select: { app: { select: { name: true } } },
        });
        return policies.map(({ app }) => app?.name).toSorted();
    };
    /** The schedules that still run, and those that keep a Backup. */
    const left = async () => {
        const [policies, artifacts] = await Promise.all([
            db().backupPolicy.findMany({ where: { deletedAt: null, enabled: true }, select: { id: true } }),
            db().backupArtifact.findMany({
                where: { deletedAt: null },
                select: { run: { select: { policyId: true } } },
            }),
        ]);
        return {
            schedules: policies.map(({ id }) => id).toSorted(),
            backups: artifacts.map(({ run }) => run.policyId).toSorted(),
        };
    };

    it("gives a new Volume of Production and Staging a default Backup, and none of a preview", async () => {
        const { organizationId, apps } = await seed();
        await backupPolicyService.backUpNewApps(
            organizationId,
            Object.values(apps).map(({ id }) => id),
        );
        expect(await backedUp()).toEqual(["api", "web"]);
    });

    it("gives none of a preview on the worker's pass either", async () => {
        await seed();
        await backupPolicyService.backUpMissingDefaults();
        expect(await backedUp()).toEqual(["api", "web"]);
    });

    it("removes the default schedules previews have, with their Backups, and makes none again", async () => {
        const { apps, schedule, removeStored } = await seed();
        const { production, staging, appPreview, environmentPreview, previewDatabase } = apps;
        const kept = [await schedule(production, true), await schedule(staging, true)].toSorted();
        const gone = [
            await schedule(appPreview, true),
            await schedule(environmentPreview, true),
            await schedule(previewDatabase, true),
        ];

        await backupPolicyService.backUpMissingDefaults();

        expect(await left()).toEqual({ schedules: kept, backups: kept });
        expect(removeStored.mock.calls.map(([{ id }]) => id).toSorted()).toEqual(gone.toSorted());

        await backupPolicyService.backUpMissingDefaults();
        expect(await left()).toEqual({ schedules: kept, backups: kept });
        expect(removeStored).toHaveBeenCalledTimes(gone.length);
    });

    it("turns off a preview's default schedule a person took a Backup with, and removes it once that Backup is gone", async () => {
        const { apps, schedule, removeStored } = await seed();
        const asked = await schedule(apps.appPreview, true, "MANUAL");

        await backupPolicyService.backUpMissingDefaults();
        const { schedules, backups } = await left();
        expect(schedules).not.toContain(asked);
        expect(backups).toEqual([asked]);
        expect(removeStored).not.toHaveBeenCalled();

        await db().backupArtifact.updateMany({ data: { deletedAt: new Date() } });
        await backupPolicyService.backUpMissingDefaults();
        expect(await db().backupPolicy.count({ where: { id: asked, deletedAt: null } })).toBe(0);
    });

    it("keeps every schedule a person made or saved, in previews too", async () => {
        const { organizationId, storageId, apps, schedule, removeStored } = await seed();
        const made = await Promise.all(Object.values(apps).map((app) => schedule(app, false)));
        const saved = await schedule(apps.appPreview, true);
        await backupPolicyService.save(organizationId, {
            id: saved,
            appId: apps.appPreview.id,
            volumeId: apps.appPreview.volumeId,
            storageConnectionId: storageId,
            name: "files",
            kind: "VOLUME",
            enabled: true,
            schedule: "0 1 * * *",
            retentionMode: "TIME",
            retentionDays: 14,
        });
        const switched = await schedule(apps.environmentPreview, true);
        await backupPolicyService.setEnabled(organizationId, switched, true);

        await backupPolicyService.backUpMissingDefaults();

        const kept = [...made, saved, switched].toSorted();
        expect(await left()).toEqual({ schedules: kept, backups: kept });
        expect(removeStored).not.toHaveBeenCalled();
    });
});

import { randomUUID } from "node:crypto";
import { createPrismaTestContext, createTestProjectAndEnvironment } from "@/__tests__/prisma-test.utils";
import { handleApiV1Request } from "@/api/v1/api-index";
import appService from "@/server/apps/app.service";
import restApiKeyService from "@/server/auth/rest-api-key.service";
import userService from "@/server/auth/user.service";
import backupPolicyService from "@/server/backups/backup-policy.service";
import databaseRestoreService from "@/server/backups/database-restore.service";
import newDatabaseRestoreService from "@/server/backups/new-database-restore.service";
import { NEW_DATABASE_DEPLOY_WITHIN_MS } from "@/server/backups/new-database-restore.utils";
import { CryptoUtils } from "@/server/utils/crypto.utils";
import { EnvVarUtils } from "@/server/utils/env-var.utils";
import { ServiceException } from "@/shared/model/service.exception.model";

const ORIGIN = { trigger: "deploy", triggeredBy: "Test" } as const;

/**
 * A restore into a new database through the control plane: what it adds, when it starts and how it ends. The runner's
 * part, which loads the Backup, is backup-runner-tasks.integration.spec.ts's.
 */
describe("a restore into a new database", () => {
    const ctx = createPrismaTestContext("new-database-restore");
    const db = () => ctx.getDataAccess().client;
    beforeEach(() => {
        vi.stubEnv("BETTER_AUTH_SECRET", "new-database-restore-integration-secret");
        vi.stubEnv(
            "FP_POSTGRES_IMAGES",
            `18=ghcr.io/fastploy/postgres:18@sha256:${"1".repeat(64)},19=ghcr.io/fastploy/postgres:19@sha256:${"2".repeat(64)}`,
        );
        // Default schedules are default-backups-at-creation.integration.spec.ts's.
        vi.spyOn(backupPolicyService, "backUpNewApps").mockResolvedValue();
        vi.spyOn(appService, "buildAndDeploy").mockImplementation(async (appId) => {
            const { id } = await db().appDeployment.create({
                data: { id: randomUUID(), appId, status: "DEPLOYING", forceBuild: false, trigger: "deploy" },
            });
            return id;
        });
    });
    afterEach(() => {
        vi.restoreAllMocks();
        vi.unstubAllEnvs();
    });

    async function setup(
        engine = { appType: "POSTGRES", image: "postgres:18.7-trixie", name: "POSTGRESQL", version: "18" },
    ) {
        const { user, organization } = await userService.registerUser(`restore-new-${randomUUID()}@example.com`, "pw");
        const compute = await db().compute.create({
            data: { organizationId: organization.id, name: "Compute", status: "READY" },
        });
        const { project, environment } = await createTestProjectAndEnvironment("Shop", organization.id, compute.id);
        const staging = await db().environment.create({
            data: {
                id: randomUUID(),
                organizationId: organization.id,
                projectId: project.id,
                computeId: compute.id,
                name: "Staging",
                slug: "staging",
                type: "STAGING",
            },
            select: { id: true, projectId: true, computeId: true, type: true },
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
        const source = await db().app.create({
            data: {
                name: "shop",
                appType: engine.appType,
                projectId: project.id,
                environmentId: environment.id,
                containerImageSource: engine.image,
                encryptedVariables: EnvVarUtils.encrypt({}),
            },
        });
        const policy = await db().backupPolicy.create({
            data: {
                organizationId: organization.id,
                computeId: compute.id,
                environmentId: environment.id,
                appId: source.id,
                storageConnectionId: storage.id,
                name: "shop backups",
                kind: "DATABASE_LOGICAL",
                databaseEngine: engine.name,
                databaseVersion: engine.version,
                schedule: "0 3 * * *",
                encryptedRecoveryKey: CryptoUtils.encrypt("recovery-key"),
            },
        });
        const backup = async (kind = "DATABASE_LOGICAL") => {
            const run = await db().backupRun.create({
                data: {
                    organizationId: organization.id,
                    computeId: compute.id,
                    policyId: policy.id,
                    status: "COMPLETED",
                    artifact: { create: { kind, objectKey: `runs/${randomUUID()}`, completedAt: new Date() } },
                },
                include: { artifact: true },
            });
            return { runId: run.id, artifactId: run.artifact?.id ?? "" };
        };
        const target = { ...environment, type: environment.type };
        return { user, organization, environment: target, staging, source, policy, backup };
    }

    async function restApi(userId: string, organizationId: string) {
        const key = await restApiKeyService.create(userId, organizationId, { name: "restore" });
        return (method: string, path: string, body?: unknown) =>
            handleApiV1Request(
                new Request(`http://fastploy.test/api/v1${path}`, {
                    method,
                    headers: { authorization: `Bearer ${key}`, "content-type": "application/json" },
                    body: body === undefined ? undefined : JSON.stringify(body),
                }),
            );
    }

    /** A restore whose new database's first Deployment ran, so the next tick takes the database. */
    async function deployed(
        organizationId: string,
        artifactId: string,
        environment: { id: string; projectId: string; computeId: string; type: string },
    ) {
        const started = await newDatabaseRestoreService.start(organizationId, artifactId, {
            environment,
            origin: ORIGIN,
        });
        await db().appDeployment.updateMany({ where: { appId: started.appId }, data: { status: "APPLIED" } });
        return started;
    }

    /** What the database backed up went through: nothing at all. */
    async function untouched(appId: string) {
        expect(await db().restoreRun.count({ where: { targetAppId: appId } })).toBe(0);
        expect(await db().appDeployment.count({ where: { appId } })).toBe(0);
        expect(await db().backupRun.count({ where: { trigger: { not: "SCHEDULED" } } })).toBe(0);
    }

    it("adds the database's copy through the REST API, deploys it, and waits for it to run", async () => {
        const { user, organization, environment, source, backup } = await setup();
        const { runId } = await backup();
        const call = await restApi(user.id, organization.id);

        const answer = await call("POST", `/apps/${source.id}/backups/${runId}/restore-new`, {});

        expect(answer.status).toBe(200);
        const { appId, restoreId, name } = await answer.json();
        expect(name).toBe("shop-restored");
        expect(await db().app.findUniqueOrThrow({ where: { id: appId } })).toMatchObject({
            appType: "POSTGRES",
            postgresMajor: 18,
            environmentId: environment.id,
        });
        expect(await db().appDeployment.count({ where: { appId } })).toBe(1);
        const followed = await call("GET", `/apps/${appId}/restores/${restoreId}`);
        expect(await followed.json()).toMatchObject({ status: "PREPARING", backupId: runId, safetyBackupId: null });
        await untouched(source.id);

        await newDatabaseRestoreService.proceed(restoreId);
        expect(await db().restoreRun.findUniqueOrThrow({ where: { id: restoreId } })).toMatchObject({
            status: "PREPARING",
            activeTargetKey: null,
        });
    });

    it("restores a database's Backup into another Environment, under the name chosen", async () => {
        const { organization, staging, backup } = await setup();
        const { artifactId } = await backup();

        const started = await newDatabaseRestoreService.start(organization.id, artifactId, {
            environment: staging,
            name: "orders-copy",
            origin: ORIGIN,
        });

        expect(started.name).toBe("orders-copy");
        expect(await db().app.findUniqueOrThrow({ where: { id: started.appId } })).toMatchObject({
            environmentId: staging.id,
        });
        expect(await db().restoreRun.findUniqueOrThrow({ where: { id: started.id } })).toMatchObject({
            status: "PREPARING",
            intoNewDatabase: true,
            targetEnvironmentId: staging.id,
        });
    });

    it("restores nothing from a deleted schedule's Backups: they went with it", async () => {
        const { organization, staging, policy, backup } = await setup();
        const { artifactId } = await backup();
        await db().backupPolicy.update({ where: { id: policy.id }, data: { deletedAt: new Date(), enabled: false } });

        await expect(
            newDatabaseRestoreService.start(organization.id, artifactId, { environment: staging, origin: ORIGIN }),
        ).rejects.toThrow("This Backup is no longer available.");
        expect(await db().restoreRun.count()).toBe(0);
    });

    it("ends when the new database's deploy fails, didn't start or takes over an hour, and keeps the database", async () => {
        const { organization, environment, source, backup } = await setup();
        const { artifactId } = await backup();
        const failed = await newDatabaseRestoreService.start(organization.id, artifactId, {
            environment,
            origin: ORIGIN,
        });
        await db().appDeployment.updateMany({
            where: { appId: failed.appId },
            data: { status: "ERROR", errorMessage: "Its Replicas never became ready." },
        });
        await newDatabaseRestoreService.proceed(failed.id);
        expect(await db().restoreRun.findUniqueOrThrow({ where: { id: failed.id } })).toMatchObject({
            status: "FAILED",
            errorCode: "NEW_DATABASE_NOT_DEPLOYED",
            errorMessage:
                "The new database didn't deploy: Its Replicas never became ready. Fix it on its Deployments, then restore into it.",
        });

        const slow = await newDatabaseRestoreService.start(organization.id, artifactId, {
            environment,
            origin: ORIGIN,
        });
        await db().restoreRun.update({
            where: { id: slow.id },
            data: { createdAt: new Date(Date.now() - NEW_DATABASE_DEPLOY_WITHIN_MS - 60_000) },
        });
        await newDatabaseRestoreService.proceed(slow.id);
        expect((await db().restoreRun.findUniqueOrThrow({ where: { id: slow.id } })).errorMessage).toBe(
            "The new database didn't deploy within an hour. Check its Deployments, then restore into it.",
        );

        vi.mocked(appService.buildAndDeploy).mockRejectedValueOnce(new ServiceException("The Compute is offline."));
        await expect(
            newDatabaseRestoreService.start(organization.id, artifactId, { environment, origin: ORIGIN }),
        ).rejects.toThrow("The Compute is offline.");
        const unstarted = await db().restoreRun.findFirstOrThrow({ orderBy: { createdAt: "desc" } });
        expect(unstarted).toMatchObject({
            status: "FAILED",
            errorMessage:
                "Fastploy added the database, but its deploy didn't start. The Compute is offline. Deploy it, then restore into it.",
        });
        expect(
            await db().app.count({ where: { id: { in: [failed.appId, slow.appId, unstarted.targetAppId ?? ""] } } }),
        ).toBe(3);
        await untouched(source.id);
    });

    it("waits for a first deploy that is retried after a failed attempt, then takes the database", async () => {
        const { user, organization, source, backup } = await setup();
        const { runId } = await backup();
        const call = await restApi(user.id, organization.id);
        vi.mocked(appService.buildAndDeploy).mockImplementationOnce(async (appId) => {
            await db().appDeployment.create({
                data: {
                    id: randomUUID(),
                    appId,
                    status: "PENDING",
                    forceBuild: false,
                    trigger: "deploy",
                    failingSince: new Date(),
                    errorMessage: "The Compute is offline.",
                },
            });
            throw new ServiceException("The Compute is offline.");
        });
        const startPrepared = vi.spyOn(databaseRestoreService, "startPrepared").mockResolvedValue();

        const answer = await call("POST", `/apps/${source.id}/backups/${runId}/restore-new`, {});

        expect(answer.status).toBe(200);
        const { appId, restoreId } = await answer.json();
        expect(await db().restoreRun.findUniqueOrThrow({ where: { id: restoreId } })).toMatchObject({
            status: "PREPARING",
            targetAppId: appId,
        });
        await newDatabaseRestoreService.proceed(restoreId);
        expect(startPrepared).not.toHaveBeenCalled();

        await db().appDeployment.updateMany({ where: { appId }, data: { status: "APPLIED", failingSince: null } });
        await newDatabaseRestoreService.proceed(restoreId);
        expect(await db().restoreRun.findUniqueOrThrow({ where: { id: restoreId } })).toMatchObject({
            status: "PREPARING",
            activeTargetKey: `database:${appId}`,
        });
        expect(startPrepared).toHaveBeenCalledWith(organization.id, restoreId);
    });

    it("adds no database to a Preview, nor to an Environment of another Organization", async () => {
        const { user, organization, environment, source, backup } = await setup();
        const { artifactId, runId } = await backup();
        const preview = await db().environment.create({
            data: {
                id: randomUUID(),
                organizationId: organization.id,
                projectId: environment.projectId,
                computeId: environment.computeId,
                name: "Preview 12",
                slug: "preview-12",
                type: "PREVIEW",
            },
            select: { id: true, projectId: true, computeId: true, type: true },
        });
        await expect(
            newDatabaseRestoreService.start(organization.id, artifactId, { environment: preview, origin: ORIGIN }),
        ).rejects.toThrow("A Preview takes no databases of its own.");

        const other = await setup();
        const call = await restApi(user.id, organization.id);
        const answer = await call("POST", `/apps/${source.id}/backups/${runId}/restore-new`, {
            environmentId: other.environment.id,
        });
        expect(answer.status).toBeGreaterThanOrEqual(400);
        expect(await answer.text()).toContain("Environment not found.");
        expect(await db().app.count({ where: { name: { endsWith: "-restored" } } })).toBe(0);
        expect(await db().restoreRun.count()).toBe(0);
    });

    it("deletes the database it added when the restore can't be recorded", async () => {
        const { organization, environment, backup } = await setup();
        const { artifactId } = await backup();
        vi.mocked(backupPolicyService.backUpNewApps).mockRejectedValueOnce(
            new Error("The schedule could not be saved."),
        );

        await expect(
            newDatabaseRestoreService.start(organization.id, artifactId, { environment, origin: ORIGIN }),
        ).rejects.toThrow("The schedule could not be saved.");

        expect(await db().app.findMany({ where: { environmentId: environment.id }, select: { name: true } })).toEqual([
            { name: "shop" },
        ]);
        expect(await db().restoreRun.count()).toBe(0);
    });

    it("takes the new database only when nothing else holds it", async () => {
        const { organization, environment, backup } = await setup();
        const { artifactId } = await backup();
        const startPrepared = vi.spyOn(databaseRestoreService, "startPrepared").mockResolvedValue();
        const other = (held: { targetAppId?: string; activeTargetKey: string }) =>
            db().restoreRun.create({
                data: {
                    organizationId: organization.id,
                    computeId: environment.computeId,
                    artifactId,
                    status: "RUNNING",
                    ...held,
                },
            });

        const busy = await deployed(organization.id, artifactId, environment);
        await other({ targetAppId: busy.appId, activeTargetKey: `volume:${busy.appId}` });
        await newDatabaseRestoreService.proceed(busy.id);
        expect(await db().restoreRun.findUniqueOrThrow({ where: { id: busy.id } })).toMatchObject({
            status: "FAILED",
            errorCode: "NEW_DATABASE_BUSY",
            activeTargetKey: null,
        });

        const raced = await deployed(organization.id, artifactId, environment);
        await other({ activeTargetKey: `database:${raced.appId}` });
        await newDatabaseRestoreService.proceed(raced.id);
        expect(await db().restoreRun.findUniqueOrThrow({ where: { id: raced.id } })).toMatchObject({
            status: "FAILED",
            errorCode: "RESTORE_ALREADY_RUNNING",
            errorMessage: "Another restore into the new database started first.",
        });
        expect(startPrepared).not.toHaveBeenCalled();
    });

    it("ends when the new database is deleted before it runs", async () => {
        const { organization, environment, backup } = await setup();
        const { artifactId } = await backup();
        const started = await newDatabaseRestoreService.start(organization.id, artifactId, {
            environment,
            origin: ORIGIN,
        });
        await db().app.delete({ where: { id: started.appId } });
        await newDatabaseRestoreService.proceed(started.id);
        expect(await db().restoreRun.findUniqueOrThrow({ where: { id: started.id } })).toMatchObject({
            status: "FAILED",
            errorCode: "NEW_DATABASE_DELETED",
        });
    });

    it("adds nothing for a continuous Backup, or for one newer than any version Fastploy adds", async () => {
        const postgres = await setup();
        const continuous = await postgres.backup("POSTGRES_PHYSICAL_FULL");
        await expect(
            newDatabaseRestoreService.start(postgres.organization.id, continuous.artifactId, {
                environment: postgres.environment,
                origin: ORIGIN,
            }),
        ).rejects.toThrow("A continuous Backup restores only into its own database.");

        const mysql = await setup({ appType: "MYSQL", image: "mysql:10.1", name: "MYSQL", version: "10.1" });
        const newer = await mysql.backup();
        await expect(
            newDatabaseRestoreService.start(mysql.organization.id, newer.artifactId, {
                environment: mysql.environment,
                origin: ORIGIN,
            }),
        ).rejects.toThrow("This Backup is from MySQL 10.1 and restores into MySQL 10.1 or newer");
        expect(await db().app.count()).toBe(2);
    });
});

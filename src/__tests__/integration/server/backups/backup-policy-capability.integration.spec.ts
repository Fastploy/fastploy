import {
    createPrismaTestContext,
    createTestOrganizationAndCompute,
    createTestProjectAndEnvironment,
} from "@/__tests__/prisma-test.utils";
import backupPolicyService from "@/server/backups/backup-policy.service";
import { EnvVarUtils } from "@/server/utils/env-var.utils";
import type { BackupPolicyEditModel } from "@/shared/model/backup-policy-edit.model";

describe("database backup capability admission", () => {
    const ctx = createPrismaTestContext("backup-policy-capability");

    async function database(
        envVars: string,
        containerImageSource = "postgres:18-alpine",
        appType = "POSTGRES",
        ports = [8080, 5432],
    ) {
        const { organization, compute } = await createTestOrganizationAndCompute("database-backup");
        const { project, environment } = await createTestProjectAndEnvironment("Database", organization.id, compute.id);
        const app = await ctx.getDataAccess().client.app.create({
            data: {
                name: "Imported database",
                projectId: project.id,
                environmentId: environment.id,
                appType,
                containerImageSource,
                encryptedVariables: EnvVarUtils.encrypt(EnvVarUtils.parse(envVars)),
                appPorts: { create: ports.map((port) => ({ port })) },
            },
        });
        const storage = await ctx.getDataAccess().client.objectStorageConnection.create({
            data: {
                organizationId: organization.id,
                name: "Backups",
                bucketName: "backups",
                endpoint: "https://s3.example.com",
                region: "us-east-1",
                encryptedAccessKeyId: "encrypted",
                encryptedSecretKey: "encrypted",
            },
        });
        const input: BackupPolicyEditModel = {
            appId: app.id,
            storageConnectionId: storage.id,
            name: "Database backup",
            kind: "DATABASE_LOGICAL",
            enabled: false,
            schedule: "0 2 * * *",
            retentionMode: "COUNT",
            retentionCount: 7,
        };
        return { organization, app, input };
    }

    it("persists a supported official database with default username and database", async () => {
        const { organization, app, input } = await database("POSTGRES_PASSWORD=existing-password");
        const policy = await backupPolicyService.save(organization.id, input);
        expect(await ctx.getDataAccess().client.backupPolicy.findUnique({ where: { id: policy.id } })).toMatchObject({
            appId: app.id,
            databaseEngine: "POSTGRESQL",
            databaseVersion: "18",
            enabled: false,
        });
        const stored = await ctx.getDataAccess().client.app.findUniqueOrThrow({ where: { id: app.id } });
        expect(stored.encryptedVariables).toBe(app.encryptedVariables);
    });

    it("persists a ClickHouse schedule with the version of its four-number image tag", async () => {
        const { organization, input } = await database(
            "CLICKHOUSE_DB=events\nCLICKHOUSE_USER=events\nCLICKHOUSE_PASSWORD=existing-password",
            `clickhouse/clickhouse-server:26.8.14.3@sha256:${"a".repeat(64)}`,
            "CLICKHOUSE",
            [8123, 9000],
        );
        const policy = await backupPolicyService.save(organization.id, input);
        expect(await ctx.getDataAccess().client.backupPolicy.findUnique({ where: { id: policy.id } })).toMatchObject({
            databaseEngine: "CLICKHOUSE",
            databaseVersion: "26.8",
        });
    });

    it.each([
        ["POSTGRES_PASSWORD_FILE=/run/secrets/password", "postgres:18-alpine", "POSTGRES_PASSWORD_FILE"],
        ["POSTGRES_PASSWORD=existing-password", "postgres:latest", "pinned version"],
    ])("rejects unusable source configuration before persisting a policy", async (envVars, image, message) => {
        const { organization, input } = await database(envVars, image);
        await expect(backupPolicyService.save(organization.id, input)).rejects.toThrow(message);
        expect(await ctx.getDataAccess().client.backupPolicy.count()).toBe(0);
    });

    it("keeps a policy disabled when its credentials are removed before enablement", async () => {
        const { organization, app, input } = await database("POSTGRES_PASSWORD=existing-password");
        const policy = await backupPolicyService.save(organization.id, input);
        await ctx.getDataAccess().client.app.update({ where: { id: app.id }, data: { encryptedVariables: null } });
        await expect(backupPolicyService.setEnabled(organization.id, policy.id, true)).rejects.toThrow(
            "POSTGRES_PASSWORD",
        );
        expect(
            (await ctx.getDataAccess().client.backupPolicy.findUniqueOrThrow({ where: { id: policy.id } })).enabled,
        ).toBe(false);
    });
});

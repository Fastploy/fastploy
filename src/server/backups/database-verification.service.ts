import { randomBytes } from "node:crypto";
import type { AgentCapability } from "@/shared/agent-protocol/v1/capabilities";
import { backupRunSpecModel } from "@/shared/model/backup-run-spec.model";
import { ServiceException } from "@/shared/model/service.exception.model";
import { isPostgresMajor, withRequiredExtensions } from "@/shared/postgres/postgres-catalog";
import dataAccess from "../adapters/db.client";
import appService from "../apps/app.service";
import { AppTemplateUtils, throwawayDatabaseVariables } from "../apps/app-template.utils";
import { managedPostgresSpec, postgresExtensionImages } from "../apps/managed-postgres.utils";
import { isManagedPostgresImage, postgresCopySource } from "../apps/postgres-images";
import { withoutOwnTls } from "../apps/public-database.utils";
import { deliveredVariables } from "../deployments/deployment-variables.utils";
import type { RuntimeSpec } from "../runtime/runtime-spec.utils";
import { deploymentSealedBundle } from "../runtime/sealed-bundle.utils";
import volumeService from "../runtime/volume.service";
import workloadDesiredService from "../runtime/workload-desired.service";
import { CryptoUtils } from "../utils/crypto.utils";
import backupPolicyUtils from "./backup-policy.utils";
import backupStorageService from "./backup-storage.service";
import { runnerContainer } from "./backup-task.utils";
import { dumpRestoreBytes } from "./restore-room.utils";
import type { TestRestore, TestRestoreKind } from "./test-restore.utils";
import { VOLUME_TASK_PATH } from "./volume-backup.service";

const NEEDS: AgentCapability[] = ["tasks.sidecars", "tasks.sidecarVolumes"];
/** Where a database without a Volume keeps its data, as its template's Volume is mounted. */
const DATA_PATHS: Record<string, string> = {
    POSTGRES: "/var/lib/fp-postgres",
    MYSQL: "/var/lib/mysql",
    MARIADB: "/var/lib/mysql",
    MONGODB: "/data/db",
    CLICKHOUSE: "/var/lib/clickhouse",
};

/**
 * The throwaway database runs beside the runner in its network namespace, with credentials of its own, and keeps its
 * data in the throwaway Volume.
 */
class DatabaseVerificationService implements TestRestoreKind {
    async plan({ artifact }: TestRestore) {
        const { appId, spec, postgres } = await this.deployed(artifact);
        const [volume, measured] = await Promise.all([
            volumeService.dataVolumeOf(appId),
            dataAccess.client.backupVerification.findFirst({
                where: { status: "COMPLETED", artifact: { run: { policyId: artifact.run.policyId } } },
                orderBy: { finishedAt: "desc" },
                select: { restoredSizeBytes: true },
            }),
        ]);
        return {
            neededBytes: dumpRestoreBytes({
                dumpBytes: Number(artifact.rawSizeBytes ?? 0),
                volume,
                measuredBytes: measured?.restoredSizeBytes ? Number(measured.restoredSizeBytes) : null,
            }),
            needs: NEEDS,
            postgresImages: postgres && [
                postgresCopySource(spec.image, postgres.major),
                ...postgresExtensionImages(postgres),
            ],
        };
    }

    async containers({ id, artifact }: TestRestore, volumeHandle: string) {
        const { policy, organizationId } = artifact.run;
        const { appId, image, spec: deployed, postgres } = await this.deployed(artifact);
        const dataVolume = await volumeService.dataVolumeOf(appId);
        const app = await appService.getExtendedForExecution(appId);
        const credentials = {
            database: "fastploy_verify",
            username: "fastploy_verify",
            password: randomBytes(32).toString("base64url"),
        };
        const variables = throwawayDatabaseVariables(app.appType, deliveredVariables(app).variables, credentials);
        const database = AppTemplateUtils.getDatabaseModelFromApp({ ...app, variables }, "127.0.0.1");
        const spec = postgres ? managedPostgresSpec(deployed, postgres) : deployed;
        const version = postgres
            ? String(postgres.major)
            : backupPolicyUtils.databaseSource(app.appType, image).version;
        const runSpec = backupRunSpecModel.parse({
            version: 1,
            action: "VERIFY",
            engine: policy.databaseEngine,
            organizationId,
            computeId: policy.computeId,
            environmentId: policy.environmentId,
            policyId: policy.id,
            runId: id,
            artifactId: artifact.id,
            objectKey: artifact.objectKey,
            recoveryKey: CryptoUtils.decrypt(policy.encryptedRecoveryKey),
            database: {
                host: "127.0.0.1",
                port: database.port,
                name: credentials.database,
                username: credentials.username,
                password: credentials.password,
                version,
                sslMode: "disable",
                authSource: policy.databaseEngine === "MONGODB" ? "admin" : undefined,
                sourceName: artifact.sourceDatabaseName ?? undefined,
            },
            volume: { path: VOLUME_TASK_PATH },
            storage: await backupStorageService.runCredentials({ ...policy, organizationId }, "RESTORE", id, appId),
        });
        const dataPath = dataVolume?.mountPath ?? DATA_PATHS[app.appType];
        return {
            // The runner only watches the Volume fill up.
            main: runnerContainer(runSpec, [
                { volume: volumeHandle, path: VOLUME_TASK_PATH, readOnly: true, snapshot: null },
            ]),
            sidecars: [
                {
                    name: "database",
                    // Root, so the image's entrypoint makes the data directory in the empty Volume.
                    spec: {
                        ...spec,
                        args: throwawayArgs(app.appType, spec.args),
                        user: null,
                        startup: null,
                        readiness: null,
                        volumes: [{ volume: volumeHandle, path: dataPath, readOnly: false, snapshot: null }],
                        preStop: null,
                        certificate: null,
                    },
                    bundle: deploymentSealedBundle(app, variables),
                },
            ],
        };
    }

    private async deployed({ kind, objectKey, postgresExtensions, run: { policy } }: TestRestore["artifact"]) {
        const { appId } = policy;
        if (kind !== "DATABASE_LOGICAL" || !objectKey || !appId || !policy.environmentId || !policy.databaseVersion)
            throw new ServiceException("This Backup is no longer available.");
        const deployment = await dataAccess.client.appDeployment.findFirst({
            where: { appId, status: "APPLIED" },
            orderBy: { createdAt: "desc" },
            select: { id: true, postgresMajor: true, image: true, app: { select: { containerImageSource: true } } },
        });
        const spec = deployment && (await workloadDesiredService.specOf(deployment.id));
        if (!deployment || !spec) throw new ServiceException("Deploy the database first, then test the Backup.");
        const { postgresMajor: major, app } = deployment;
        const postgres =
            isManagedPostgresImage(app.containerImageSource) && isPostgresMajor(major)
                ? { major, extensions: withRequiredExtensions(postgresExtensions) }
                : undefined;
        // The image that runs, as an update names the next one before it runs.
        return { appId, image: deployment.image ?? app.containerImageSource, spec, postgres };
    }
}

/** The throwaway copy gets no certificate, and MySQL's binary log would hold every row a second time. */
function throwawayArgs(appType: string, args: RuntimeSpec["args"]): RuntimeSpec["args"] {
    const own = withoutOwnTls(appType, args);
    return appType === "MYSQL" ? [...(own ?? []), "--skip-log-bin"] : own;
}

const databaseVerificationService = new DatabaseVerificationService();
export default databaseVerificationService;

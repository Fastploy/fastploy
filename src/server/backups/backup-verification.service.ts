import { randomBytes, randomUUID } from "node:crypto";
import type { Prisma } from "@prisma/client";
import type { BackupDatabaseEngine } from "@/shared/model/backup-policy-edit.model";
import { backupRunSpecModel } from "@/shared/model/backup-run-spec.model";
import { ServiceException } from "@/shared/model/service.exception.model";
import { isPostgresMajor, withRequiredExtensions } from "@/shared/postgres/postgres-catalog";
import dataAccess from "../adapters/db.client";
import appService from "../apps/app.service";
import { AppTemplateUtils, throwawayDatabaseVariables } from "../apps/app-template.utils";
import { managedPostgresSpec } from "../apps/managed-postgres.utils";
import { isManagedPostgresImage } from "../apps/postgres-images";
import { deliveredVariables } from "../deployments/deployment-variables.utils";
import { deploymentSealedBundle } from "../runtime/sealed-bundle.utils";
import taskService from "../runtime/task.service";
import workloadDesiredService from "../runtime/workload-desired.service";
import { CryptoUtils } from "../utils/crypto.utils";
import backupPolicyUtils from "./backup-policy.utils";
import backupStorageService from "./backup-storage.service";
import { RUNNER_TIMEOUT_SECONDS, runnerContainer, verificationTaskSource } from "./backup-task.utils";
import backupVerificationLifecycleService from "./backup-verification-lifecycle.service";
import volumeVerificationService from "./volume-verification.service";

const verificationArtifactInclude = {
    run: {
        include: {
            policy: true,
        },
    },
} as const;

type VerificationArtifact = Prisma.BackupArtifactGetPayload<{ include: typeof verificationArtifactInclude }>;
type LogicalVerificationContext = {
    artifactId: string;
    objectKey: string;
    sizeBytes: bigint | null;
    sourceDatabaseName: string | null;
    policy: {
        id: string;
        appId: string;
        environmentId: string;
        computeId: string;
        databaseEngine: BackupDatabaseEngine;
        databaseVersion: string;
        storageConnectionId: string;
        encryptedRecoveryKey: string;
    };
    postgresExtensions: string[];
};

class BackupVerificationService {
    async start(
        organizationId: string,
        artifactId: string,
        options: { trigger?: "MANUAL" | "AFTER_BACKUP" | "SCHEDULED"; scheduleSlot?: Date } = {},
    ) {
        const artifact = await this.findArtifact(organizationId, artifactId);
        if (artifact?.kind?.startsWith("POSTGRES_PHYSICAL_")) {
            const { default: postgresPhysicalVerificationService } = await import(
                "./postgres-physical-verification.service"
            );
            return postgresPhysicalVerificationService.start(organizationId, artifactId, options);
        }
        if (artifact?.kind === "VOLUME")
            return volumeVerificationService.start(artifact.id, artifact.run.policy.volumeId, options);
        const context = this.logicalContext(artifact);
        const verification = await backupVerificationLifecycleService.create(randomUUID(), artifactId, options);
        try {
            const task = await this.startTask(context, organizationId, verification.id);
            await backupVerificationLifecycleService.markRunning(verification.id, task.id);
        } catch (error) {
            await backupVerificationLifecycleService.markScheduleFailed(
                verification.id,
                error instanceof ServiceException
                    ? error.message
                    : "Couldn't start the test restore on your Compute. Try again.",
            );
            throw error;
        }
        return verification;
    }

    /**
     * The throwaway database runs beside the runner in its network namespace, with no Volume and credentials of its
     * own.
     */
    private async startTask(context: LogicalVerificationContext, organizationId: string, verificationId: string) {
        const { policy } = context;
        const app = await appService.getExtendedForExecution(policy.appId);
        const deployment = await dataAccess.client.appDeployment.findFirst({
            where: { appId: app.id, status: "APPLIED" },
            orderBy: { createdAt: "desc" },
            select: { id: true, postgresMajor: true },
        });
        const deployed = deployment && (await workloadDesiredService.specOf(deployment.id));
        if (!deployment || !deployed) throw new ServiceException("Deploy the database first, then test the Backup.");
        const credentials = {
            database: "fastploy_verify",
            username: "fastploy_verify",
            password: randomBytes(32).toString("base64url"),
        };
        const variables = throwawayDatabaseVariables(app.appType, deliveredVariables(app).variables, credentials);
        const database = AppTemplateUtils.getDatabaseModelFromApp({ ...app, variables }, "127.0.0.1");
        const major = deployment.postgresMajor;
        const managed = isManagedPostgresImage(app.containerImageSource) && isPostgresMajor(major);
        const spec = managed
            ? managedPostgresSpec(deployed, { major, extensions: withRequiredExtensions(context.postgresExtensions) })
            : deployed;
        const version = managed
            ? String(major)
            : backupPolicyUtils.databaseSource(app.appType, app.containerImageSource).version;
        const runSpec = backupRunSpecModel.parse({
            version: 1,
            action: "VERIFY",
            engine: policy.databaseEngine,
            organizationId,
            computeId: policy.computeId,
            environmentId: policy.environmentId,
            policyId: policy.id,
            runId: verificationId,
            artifactId: context.artifactId,
            objectKey: context.objectKey,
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
                sourceName: context.sourceDatabaseName ?? undefined,
            },
            storage: await backupStorageService.runCredentials(
                { ...policy, organizationId },
                "RESTORE",
                verificationId,
                policy.appId,
            ),
        });
        return taskService.startOwn({
            appId: policy.appId,
            source: verificationTaskSource(verificationId),
            timeoutSeconds: RUNNER_TIMEOUT_SECONDS,
            placement: "ANY",
            needs: ["tasks.sidecars"],
            main: runnerContainer(runSpec),
            sidecars: [
                {
                    name: "database",
                    // Root, so the image's entrypoint makes the data directory a Volume would have held.
                    spec: {
                        ...spec,
                        user: null,
                        startup: null,
                        readiness: null,
                        volumes: [],
                        preStop: null,
                        certificate: null,
                    },
                    bundle: deploymentSealedBundle(app, variables),
                },
            ],
        });
    }

    private async findArtifact(organizationId: string, artifactId: string): Promise<VerificationArtifact | null> {
        return dataAccess.client.backupArtifact.findFirst({
            where: {
                id: artifactId,
                kind: { in: ["DATABASE_LOGICAL", "POSTGRES_PHYSICAL_FULL", "POSTGRES_PHYSICAL_INCREMENTAL", "VOLUME"] },
                completedAt: { not: null },
                deletedAt: null,
                run: { organizationId, status: "COMPLETED" },
            },
            include: verificationArtifactInclude,
        });
    }

    private logicalContext(artifact: VerificationArtifact | null): LogicalVerificationContext {
        const policy = artifact?.run.policy;
        if (
            artifact?.kind !== "DATABASE_LOGICAL" ||
            !artifact?.objectKey ||
            !policy?.appId ||
            !policy.environmentId ||
            !policy.databaseEngine ||
            !policy.databaseVersion
        ) {
            throw new ServiceException("This Backup is no longer available.");
        }
        return {
            artifactId: artifact.id,
            objectKey: artifact.objectKey,
            sizeBytes: artifact.sizeBytes,
            sourceDatabaseName: artifact.sourceDatabaseName,
            policy: {
                id: policy.id,
                appId: policy.appId,
                environmentId: policy.environmentId,
                computeId: policy.computeId,
                databaseEngine: policy.databaseEngine as LogicalVerificationContext["policy"]["databaseEngine"],
                databaseVersion: policy.databaseVersion,
                storageConnectionId: policy.storageConnectionId,
                encryptedRecoveryKey: policy.encryptedRecoveryKey,
            },
            postgresExtensions: artifact.postgresExtensions,
        };
    }
}

const backupVerificationService = new BackupVerificationService();
export default backupVerificationService;

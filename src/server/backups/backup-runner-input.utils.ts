import type { BackupArtifact } from "@prisma/client";
import type { DatabaseTemplateInfoModel } from "@/shared/model/database-template-info.model";
import { walSlotName } from "./postgres-wal-stream.utils";

export function backupRunnerDatabase(database: DatabaseTemplateInfoModel, version: string | null, engine?: string) {
    return {
        host: database.hostname,
        port: database.port,
        name: database.databaseName,
        username: database.username,
        password: database.password,
        version,
        sslMode: "disable",
        authSource: engine === "MONGODB" ? "admin" : undefined,
    };
}

export function backupRunnerPhysicalPlan(
    plan: { type: "FULL" | "INCREMENTAL"; parent?: Pick<BackupArtifact, "id" | "objectKey"> } | undefined,
    policyId: string,
    objectKey: string,
    parentStorage?: object,
) {
    if (!plan) return undefined;
    return {
        type: plan.type,
        slotName: `fp_base_${policyId.replaceAll("-", "")}`,
        // So the WAL from this Backup's start on is kept until streamed.
        walSlotName: walSlotName(policyId),
        manifestObjectKey: `${objectKey}.pg-manifest`,
        parentArtifactId: plan.parent?.id,
        parentManifestObjectKey: plan.parent?.objectKey ? `${plan.parent.objectKey}.pg-manifest` : undefined,
        parentStorage,
    };
}

export function backupRunnerRestoreArtifacts(
    chain: Array<Pick<BackupArtifact, "id" | "kind" | "objectKey" | "codec" | "timelineId" | "walEnd" | "completedAt">>,
) {
    return chain.map((artifact) => ({
        type: artifact.kind === "POSTGRES_PHYSICAL_FULL" ? "FULL" : "INCREMENTAL",
        artifactId: artifact.id,
        objectKey: artifact.objectKey,
        manifestObjectKey: `${artifact.objectKey}.pg-manifest`,
        codec: artifact.codec,
        timelineId: artifact.timelineId,
        walEnd: artifact.walEnd,
        completedAt: artifact.completedAt?.toISOString(),
    }));
}

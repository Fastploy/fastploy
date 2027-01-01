import { Prisma } from "@prisma/client";
import { ServiceException } from "@/shared/model/service.exception.model";
import { STOPPED_DATABASE_SCHEDULE } from "./backup-policy.utils";

/** The worker deletes a claimed Backup within this long; a claim older than it was abandoned. */
const ABANDONED_CLAIM_MS = 10 * 60_000;

export const ACTIVE_RESTORE_STATUSES = ["PREPARING", "PENDING", "RUNNING", "FINALIZING", "CANCELLING"];

/**
 * Retention and the Restores that read a Backup both lock its artifact row in the transaction that records them, so
 * neither acts on a state the other is changing.
 */
export async function lockArtifactForUse(tx: Prisma.TransactionClient, artifactId: string): Promise<void> {
    const chain = await tx.$queryRaw<Array<{ deletedAt: Date | null; deletionStatus: string | null }>>`
        WITH RECURSIVE chain AS (
            SELECT id, "parentArtifactId" FROM "BackupArtifact" WHERE id = ${artifactId}
            UNION
            SELECT parent.id, parent."parentArtifactId"
            FROM "BackupArtifact" parent JOIN chain ON parent.id = chain."parentArtifactId"
        )
        SELECT artifact."deletedAt", artifact."deletionStatus" FROM "BackupArtifact" artifact
        WHERE artifact.id IN (SELECT id FROM chain)
        ORDER BY artifact.id
        FOR SHARE OF artifact`;
    if (chain.length === 0 || chain.some(({ deletedAt, deletionStatus }) => deletedAt || deletionStatus)) {
        throw new ServiceException("This Backup is being deleted. Choose another one.");
    }
}

/**
 * App deletion marks the App before it looks for Restores from its Backups, so it either sees this Restore or makes the
 * Restore refuse.
 */
export async function lockSourceAppForRestore(tx: Prisma.TransactionClient, artifactId: string): Promise<void> {
    const [source] = await tx.$queryRaw<Array<{ deletionStatus: string | null }>>`
        SELECT app."deletionStatus" FROM "App" app
        JOIN "BackupPolicy" policy ON policy."appId" = app.id
        JOIN "BackupRun" run ON run."policyId" = policy.id
        JOIN "BackupArtifact" artifact ON artifact."runId" = run.id
        WHERE artifact.id = ${artifactId}
        FOR SHARE OF app`;
    if (source?.deletionStatus) {
        throw new ServiceException(
            "The database this Backup came from is being deleted. Try again once the deletion finishes.",
        );
    }
}

/**
 * Exclusive, so it waits for any admission still in flight and sees what it recorded. The Backup of a restore that left
 * its database empty stays, as does the copy saved first: Undo restore, offered on the one, puts the other back.
 */
export async function claimArtifactForDeletion(tx: Prisma.TransactionClient, artifactId: string): Promise<boolean> {
    await tx.$queryRaw`SELECT id FROM "BackupArtifact" WHERE id = ${artifactId} FOR UPDATE`;
    const [usage] = await tx.$queryRaw<Array<{ inUse: boolean }>>`
        WITH RECURSIVE dependents AS (
            SELECT id FROM "BackupArtifact" WHERE id = ${artifactId}
            UNION
            SELECT child.id FROM "BackupArtifact" child JOIN dependents ON child."parentArtifactId" = dependents.id
        )
        SELECT EXISTS (
            SELECT 1 FROM "RestoreRun"
            WHERE (status IN (${Prisma.join(ACTIVE_RESTORE_STATUSES)}) OR "databaseEmptied" AND "targetAppId" IS NOT NULL)
                AND ("artifactId" IN (SELECT id FROM dependents) OR "preRestoreArtifactId" IN (SELECT id FROM dependents))
        ) OR EXISTS (
            SELECT 1 FROM "BackupVerification"
            WHERE "activeKey" IS NOT NULL AND "artifactId" IN (SELECT id FROM dependents)
        ) AS "inUse"`;
    if (usage?.inUse) return false;
    // A worker that stopped mid-way left it: the deletion runs again.
    const abandoned = new Date(Date.now() - ABANDONED_CLAIM_MS);
    const claimed = await tx.backupArtifact.updateMany({
        where: {
            id: artifactId,
            deletedAt: null,
            run: { policy: { NOT: STOPPED_DATABASE_SCHEDULE } },
            OR: [
                { deletionStatus: null },
                { deletionStatus: "FAILED" },
                { deletionStatus: { in: ["PENDING", "RUNNING"] }, updatedAt: { lt: abandoned } },
            ],
        },
        data: { deletionStatus: "PENDING", deletionError: null },
    });
    return claimed.count === 1;
}

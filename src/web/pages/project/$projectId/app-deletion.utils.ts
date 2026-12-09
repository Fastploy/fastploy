import type { AppExtendedModel } from "@/shared/model/app-extended.model";

type DeletingApp = Pick<AppExtendedModel, "deletionStatus" | "deletionRequestedAt" | "deletionStartedAt">;

/**
 * Whether a deletion waits for its last Backups: it started after it was requested, then went back to PENDING,
 * which only waiting for those Backups does. The reconciler checks them each minute and RUNNING shows meanwhile.
 */
export function isTakingLastBackup({ deletionStatus, deletionRequestedAt, deletionStartedAt }: DeletingApp) {
    if (deletionStatus !== "PENDING" || !deletionRequestedAt || !deletionStartedAt) return false;
    return new Date(deletionStartedAt) >= new Date(deletionRequestedAt);
}

/** What a deleting App shows while its deletion runs. */
export const deletingLabel = (app: DeletingApp) => (isTakingLastBackup(app) ? "Taking a last backup…" : "Deleting…");

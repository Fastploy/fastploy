import type { App, Project } from "@prisma/client";
import type { ProjectDeletionModel } from "@/shared/model/project-extended.model";
import { isLastBackupFailure, MAX_DELETION_ATTEMPTS } from "../apps/app-deletion.service";

type DeletingProject = Pick<Project, "deletionRequestedAt" | "deletionAppCount" | "deletionError"> & {
    apps: Pick<App, "deletionStatus" | "deletionError" | "deletionAttempts">[];
};

/** Null while the Project is not being deleted. */
export function projectDeletionProgress(project: DeletingProject): ProjectDeletionModel | null {
    if (!project.deletionRequestedAt) return null;
    // Apps created during the deletion go too, so the total never drops below what is left.
    const total = Math.max(project.deletionAppCount ?? 0, project.apps.length);
    const failed = project.apps.filter(({ deletionStatus }) => deletionStatus === "FAILED");
    const stopped = failed.find(({ deletionAttempts }) => deletionAttempts >= MAX_DELETION_ATTEMPTS);
    const error = (stopped ?? failed[0])?.deletionError ?? project.deletionError;
    return {
        total,
        deleted: total - project.apps.length,
        error,
        stopped: stopped !== undefined,
        lastBackupFailed: isLastBackupFailure(error),
    };
}

/**
 * Whether deleting it loses data: it has Apps, and one of its Environments held data (Environment.deployedAt, which
 * EnvironmentService.markDeployed sets). Deleting one that does not takes a plain confirm in the dashboard.
 */
export function projectHoldsData(project: { apps: unknown[]; environments: { deployedAt: Date | null }[] }) {
    return project.apps.length > 0 && project.environments.some((environment) => environment.deployedAt !== null);
}

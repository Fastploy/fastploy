import type { App, Environment, Prisma, Project } from "@prisma/client";

/** The App columns Project lists need. Pages receive these rows, so never add a secret column here. */
export const projectAppSummarySelect = {
    id: true,
    name: true,
    environmentId: true,
    replicas: true,
    autoscalingEnabled: true,
    autoscalingMinReplicas: true,
    autoscalingMaxReplicas: true,
    deletionStatus: true,
    deletionError: true,
    deletionAttempts: true,
} satisfies Prisma.AppSelect;

export type ProjectExtendedModel = Project & {
    apps: Pick<App, keyof typeof projectAppSummarySelect>[];
    environments: Environment[];
};

export type ProjectDeletionModel = {
    /** The Apps the deletion removes, and how many of them are gone. */
    total: number;
    deleted: number;
    /** Why an App, or the Project itself, could not be removed yet. */
    error: string | null;
    /** An App ran out of tries: nothing moves until someone deletes the Project again. */
    stopped: boolean;
    /** The error is an App's failed last Backup, which deleting without a last Backup gets past. */
    lastBackupFailed: boolean;
};

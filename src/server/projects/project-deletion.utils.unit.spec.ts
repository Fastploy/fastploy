vi.mock("../apps/app-deletion.service", () => ({
    MAX_DELETION_ATTEMPTS: 5,
    isLastBackupFailure: (error: string | null) => error === "The Backup taken before deleting docs failed.",
}));

import { projectDeletionProgress } from "./project-deletion.utils";

const deleting = {
    deletionRequestedAt: new Date(0),
    deletionAppCount: 20,
    deletionError: null,
};
const app = (deletionStatus: string | null, deletionAttempts = 0, deletionError: string | null = null) => ({
    deletionStatus,
    deletionAttempts,
    deletionError,
});

describe("projectDeletionProgress", () => {
    it("says nothing about a Project that is not being deleted", () => {
        expect(projectDeletionProgress({ ...deleting, deletionRequestedAt: null, apps: [] })).toBeNull();
    });

    it("counts the Apps gone against those the deletion started with", () => {
        const apps = Array.from({ length: 12 }, () => app("PENDING"));

        expect(projectDeletionProgress({ ...deleting, apps })).toEqual({
            total: 20,
            deleted: 8,
            error: null,
            stopped: false,
            lastBackupFailed: false,
        });
    });

    it("never counts fewer Apps than are left, when some were created during the deletion", () => {
        const apps = [app("PENDING"), app("PENDING"), app(null)];

        expect(projectDeletionProgress({ ...deleting, deletionAppCount: 2, apps })).toMatchObject({
            total: 3,
            deleted: 0,
        });
        expect(projectDeletionProgress({ ...deleting, deletionAppCount: null, apps: [] })).toMatchObject({
            total: 0,
            deleted: 0,
        });
    });

    it("gives a failed App's reason while the reconciler still retries it", () => {
        const apps = [app("PENDING"), app("FAILED", 2, "Compute offline.")];

        expect(projectDeletionProgress({ ...deleting, apps })).toMatchObject({
            error: "Compute offline.",
            stopped: false,
        });
    });

    it("stops with the reason of an App that ran out of tries, before one still retrying", () => {
        const apps = [app("FAILED", 1, "Retrying."), app("FAILED", 5, "Detach the shared Volume first.")];

        expect(projectDeletionProgress({ ...deleting, apps })).toMatchObject({
            error: "Detach the shared Volume first.",
            stopped: true,
        });
    });

    it("gives why the Project itself could not be removed once its Apps were", () => {
        expect(
            projectDeletionProgress({ ...deleting, deletionError: "Could not remove the Environments.", apps: [] }),
        ).toEqual({
            total: 20,
            deleted: 20,
            error: "Could not remove the Environments.",
            stopped: false,
            lastBackupFailed: false,
        });
    });

    it("says when an App's failed last Backup stopped it, which deleting without one gets past", () => {
        const apps = [app("FAILED", 5, "The Backup taken before deleting docs failed.")];

        expect(projectDeletionProgress({ ...deleting, apps })).toMatchObject({ stopped: true, lastBackupFailed: true });
    });
});

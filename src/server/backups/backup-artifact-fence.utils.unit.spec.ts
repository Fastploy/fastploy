import type { Prisma } from "@prisma/client";
import { claimArtifactForDeletion, lockArtifactForUse } from "./backup-artifact-fence.utils";

const transaction = (rows: unknown[][], claimed = 1) => {
    const queryRaw = vi.fn();
    for (const result of rows) queryRaw.mockResolvedValueOnce(result);
    const updateMany = vi.fn().mockResolvedValue({ count: claimed });
    return {
        tx: { $queryRaw: queryRaw, backupArtifact: { updateMany } } as unknown as Prisma.TransactionClient,
        queryRaw,
        updateMany,
    };
};

describe("using a Backup while retention may delete it", () => {
    it("lets a Restore or verification use a Backup whose chain nobody is deleting", async () => {
        const { tx, queryRaw } = transaction([[{ deletedAt: null, deletionStatus: null }]]);

        await expect(lockArtifactForUse(tx, "artifact-1")).resolves.toBeUndefined();
        const [sql, artifactId] = queryRaw.mock.calls[0];
        expect(sql.join("?")).toMatch(/WITH RECURSIVE chain[\s\S]*FOR SHARE OF artifact/);
        expect(artifactId).toBe("artifact-1");
    });

    it.each([
        ["gone", []],
        ["already deleted", [{ deletedAt: new Date(), deletionStatus: "COMPLETED" }]],
    ])("refuses a Backup that is %s", async (_, rows) => {
        const { tx } = transaction([rows]);

        await expect(lockArtifactForUse(tx, "artifact-1")).rejects.toThrow("being deleted");
    });

    it("claims an unused Backup for deletion only after locking it", async () => {
        const { tx, queryRaw, updateMany } = transaction([[], [{ inUse: false }]]);

        expect(await claimArtifactForDeletion(tx, "artifact-1")).toBe(true);
        expect(queryRaw.mock.calls[0][0].join("?")).toContain("FOR UPDATE");
        expect(queryRaw.mock.calls[1][0].join("?")).toMatch(/WITH RECURSIVE dependents[\s\S]*"RestoreRun"/);
        expect(queryRaw).toHaveBeenCalledBefore(updateMany);
        expect(updateMany).toHaveBeenCalledWith({
            where: {
                id: "artifact-1",
                deletedAt: null,
                run: { policy: { NOT: { kind: { not: "VOLUME" }, app: { desiredState: "STOPPED" } } } },
                OR: [
                    { deletionStatus: null },
                    { deletionStatus: "FAILED" },
                    { deletionStatus: { in: ["PENDING", "RUNNING"] }, updatedAt: { lt: expect.any(Date) } },
                ],
            },
            data: { deletionStatus: "PENDING", deletionError: null },
        });
    });

    it("does not claim a Backup another deletion already holds", async () => {
        const { tx } = transaction([[], [{ inUse: false }]], 0);

        expect(await claimArtifactForDeletion(tx, "artifact-1")).toBe(false);
    });
});

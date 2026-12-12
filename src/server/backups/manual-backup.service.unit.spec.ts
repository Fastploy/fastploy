const mocks = vi.hoisted(() => ({
    listPolicies: vi.fn(),
    databaseManual: vi.fn(),
    volumeManual: vi.fn(),
}));
vi.mock("../adapters/db.client", () => ({ default: { client: { backupPolicy: { findMany: mocks.listPolicies } } } }));
vi.mock("./backup-execution.service", () => ({ default: { startManual: mocks.databaseManual } }));
vi.mock("./volume-backup.service", () => ({ default: { startManual: mocks.volumeManual } }));

import manualBackupService from "./manual-backup.service";

beforeEach(() => {
    vi.clearAllMocks();
    mocks.databaseManual.mockResolvedValue({ id: "database-run" });
    mocks.volumeManual.mockResolvedValue({ id: "volume-run" });
});

describe("start", () => {
    it("hands each kind of schedule to the service that runs it", async () => {
        await expect(
            manualBackupService.start("organization-1", { id: "p1", kind: "DATABASE_LOGICAL" }),
        ).resolves.toEqual({ id: "database-run" });
        await manualBackupService.start("organization-1", { id: "p2", kind: "POSTGRES_PHYSICAL" });
        expect(mocks.databaseManual).toHaveBeenLastCalledWith("organization-1", "p2");
        await expect(manualBackupService.start("organization-1", { id: "p3", kind: "VOLUME" })).resolves.toEqual({
            id: "volume-run",
        });
        expect(mocks.volumeManual).toHaveBeenCalledWith("organization-1", "p3");
        await expect(manualBackupService.start("organization-1", { id: "p4", kind: "UNKNOWN" })).rejects.toThrow(
            "can't run manually",
        );
    });
});

describe("startForApp", () => {
    it("backs a database up now on its newest running schedule, and says when it has none", async () => {
        mocks.listPolicies.mockResolvedValueOnce([
            { id: "volume-policy", kind: "VOLUME" },
            { id: "policy-2", kind: "DATABASE_LOGICAL" },
        ]);
        await expect(manualBackupService.startForApp("organization-1", "app-1")).resolves.toEqual({
            id: "database-run",
        });
        expect(mocks.listPolicies).toHaveBeenCalledWith(
            expect.objectContaining({
                where: expect.objectContaining({ appId: "app-1", deletedAt: null, enabled: true }),
                orderBy: { createdAt: "desc" },
            }),
        );
        expect(mocks.databaseManual).toHaveBeenCalledWith("organization-1", "policy-2");
        mocks.listPolicies.mockResolvedValueOnce([]);
        await expect(manualBackupService.startForApp("organization-1", "app-1")).rejects.toThrow(
            "This database has no Backup schedule.",
        );
    });

    it("backs Redis, or a database with only its Volume's schedule, up through that Volume", async () => {
        mocks.listPolicies.mockResolvedValueOnce([{ id: "volume-policy", kind: "VOLUME" }]);
        await expect(manualBackupService.startForApp("organization-1", "app-1")).resolves.toEqual({ id: "volume-run" });
        expect(mocks.volumeManual).toHaveBeenCalledWith("organization-1", "volume-policy");
        expect(mocks.databaseManual).not.toHaveBeenCalled();
    });
});

const mocks = vi.hoisted(() => ({
    findPolicies: vi.fn(),
    findRuns: vi.fn(),
    findRun: vi.fn(),
    findRestore: vi.fn(),
    findTest: vi.fn(),
}));
vi.mock("../adapters/db.client", () => ({
    default: {
        client: {
            backupPolicy: { findMany: mocks.findPolicies },
            backupRun: { findMany: mocks.findRuns, findFirst: mocks.findRun },
            restoreRun: { findFirst: mocks.findRestore },
            backupVerification: { findFirst: mocks.findTest },
        },
    },
}));

import backupCatalogService, { appBackupsService } from "./backup-catalog.service";
import { BACKUP_USES } from "./backup-retention.utils";

const replayedTo = {
    where: {
        status: "COMPLETED",
        restoreVerified: true,
        completeUntil: { not: null },
        artifact: { deletedAt: null, run: { policyId: "POSTGRES_PHYSICAL" } },
    },
    orderBy: { completeUntil: "desc" },
    select: { completeUntil: true },
};

beforeEach(() => {
    mocks.findTest.mockResolvedValue(null);
    mocks.findRuns.mockResolvedValue([]);
});

describe("Backup catalog restore availability", () => {
    beforeEach(() => {
        mocks.findPolicies.mockResolvedValue(
            ["POSTGRES_PHYSICAL", "DATABASE_LOGICAL", "VOLUME"].map((kind) => ({
                id: kind,
                kind,
                storageConnection: { name: "Storage" },
                runs: [],
            })),
        );
    });
    it("says up to when a Continuous PostgreSQL schedule is restorable, from its latest Test restore that replayed WAL", async () => {
        mocks.findTest.mockResolvedValue({ completeUntil: new Date("2026-09-27T10:15:00Z") });

        const rows = await backupCatalogService.getRows("organization-1");

        expect(rows.map(({ kind, restorableUpTo }) => ({ kind, restorableUpTo }))).toEqual([
            { kind: "POSTGRES_PHYSICAL", restorableUpTo: "2026-09-27T10:15:00.000Z" },
            { kind: "DATABASE_LOGICAL", restorableUpTo: undefined },
            { kind: "VOLUME", restorableUpTo: undefined },
        ]);
        expect(mocks.findTest).toHaveBeenCalledTimes(1);
        expect(mocks.findTest).toHaveBeenCalledWith(replayedTo);
    });
    it("names the latest Test restore of a schedule where it failed, and which schedules use Fastploy Backups", async () => {
        mocks.findPolicies.mockResolvedValue(
            ["failed", "passed", "manual"].map((id) => ({
                id,
                kind: "DATABASE_LOGICAL",
                verificationMode: id === "manual" ? "MANUAL" : "AFTER_BACKUP",
                storageConnection: { name: "Storage", managed: id === "failed" },
                runs: [],
            })),
        );
        const tested = (policyId: string, status: string) => ({
            policyId,
            artifact: {
                verifications: [
                    { status, createdAt: new Date("2026-09-10T03:10:00Z"), errorMessage: "A table is missing." },
                ],
            },
        });
        mocks.findRuns.mockResolvedValue([tested("failed", "FAILED"), tested("passed", "COMPLETED")]);

        const rows = await backupCatalogService.getRows("organization-1");

        expect(rows.map(({ failedTest }) => failedTest)).toEqual([
            { at: "2026-09-10T03:10:00.000Z", errorMessage: "A table is missing." },
            undefined,
            undefined,
        ]);
        expect(rows.map(({ managedStorage }) => managedStorage)).toEqual([true, false, false]);
        expect(mocks.findRuns).toHaveBeenCalledWith(
            expect.objectContaining({ where: expect.objectContaining({ policyId: { in: ["failed", "passed"] } }) }),
        );
    });
    it("names no Stack for a schedule the file leaves to the dashboard, or for a Volume's", async () => {
        const membership = (managedFields: string[]) => [
            { managedFields: JSON.stringify(managedFields), stack: { name: "shop" } },
        ];
        mocks.findPolicies.mockResolvedValue(
            [
                {
                    kind: "DATABASE_LOGICAL",
                    app: { project: {}, appVolumes: [], stackMemberships: membership(["replicas"]) },
                },
                {
                    kind: "VOLUME",
                    app: { project: {}, appVolumes: [], stackMemberships: membership(["backupPolicy"]) },
                },
                { kind: "DATABASE_LOGICAL", app: { project: {}, appVolumes: [], stackMemberships: [] } },
            ].map((policy, index) => ({ id: `${index}`, storageConnection: { name: "Storage" }, runs: [], ...policy })),
        );

        const rows = await backupCatalogService.getRows("organization-1");

        expect(rows.map((row) => row.fileStack)).toEqual([undefined, undefined, undefined]);
    });
    it("says which Continuous PostgreSQL Backups can't restore the latest data, and why", async () => {
        const run = (walGeneration: number) => ({
            createdAt: new Date(),
            artifact: { kind: "POSTGRES_PHYSICAL_FULL", walGeneration, restoreRuns: [], verifications: [] },
        });
        const schedule = (enabled: boolean) => ({
            id: `${enabled}`,
            kind: "POSTGRES_PHYSICAL",
            enabled,
            walGeneration: 2,
            storageConnection: { name: "Storage" },
            runs: [run(2), run(1)],
        });
        mocks.findPolicies.mockResolvedValue([schedule(true), schedule(false)]);

        const [on, paused] = await backupCatalogService.getRows("organization-1");

        const reasons = (row: typeof on) => row.runs.map(({ artifact }) => artifact?.latestBlockedReason);
        expect(reasons(on)).toEqual([undefined, expect.stringContaining("after this Backup")]);
        expect(reasons(paused)).toEqual([
            expect.stringContaining("are paused"),
            expect.stringContaining("after this Backup"),
        ]);
    });
    it("serializes runs with their live artifacts, restores and verifications", async () => {
        const created = new Date("2026-09-01T00:00:00Z");
        const finished = new Date("2026-09-01T00:02:00Z");
        const run = (
            id: string,
            artifact: Record<string, unknown> | null,
            overrides: Record<string, unknown> = {},
        ) => ({
            id,
            status: "COMPLETED",
            trigger: "SCHEDULE",
            createdAt: created,
            finishedAt: finished,
            errorMessage: null,
            attemptCount: 1,
            durationMs: 120_000,
            artifact,
            ...overrides,
        });
        const artifact = (overrides: Record<string, unknown> = {}) => ({
            id: "artifact-1",
            kind: "DATABASE_LOGICAL",
            deletedAt: null,
            sourceIdentityFingerprint: null,
            sizeBytes: BigInt(2048),
            rawSizeBytes: BigInt(4096),
            completedAt: finished,
            lastVerifiedAt: finished,
            restoreRuns: [
                {
                    id: "restore-1",
                    status: "COMPLETED",
                    errorMessage: null,
                    createdAt: finished,
                    preRestoreArtifactId: null,
                    preRestoreSnapshot: { state: "READY" },
                    targetAppId: "app-1",
                },
                ...["FAILED", "CANCELLED"].flatMap((status) =>
                    [false, true].map((databaseEmptied) => ({
                        id: `${status}-${databaseEmptied}`,
                        status,
                        errorMessage: null,
                        createdAt: finished,
                        preRestoreArtifactId: "safety-1",
                        databaseEmptied,
                        targetAppId: "app-1",
                    })),
                ),
            ],
            verifications: [
                {
                    id: "verification-1",
                    status: "PASSED",
                    createdAt: finished,
                    durationMs: null,
                    restoredSizeBytes: BigInt(1024),
                    tableCount: 3,
                    schemaCount: null,
                    restoreVerified: true,
                    errorMessage: "This Backup has 3 tables; the one before it had 4.",
                },
            ],
            ...overrides,
        });
        mocks.findPolicies.mockResolvedValue([
            {
                id: "policy-1",
                kind: "DATABASE_LOGICAL",
                app: {
                    id: "app-1",
                    name: "Shop DB",
                    project: { name: "Shop" },
                    appVolumes: [{ server: { lossConfirmedAt: new Date() } }],
                    stackMemberships: [{ managedFields: '["backupPolicy"]', stack: { name: "shop" } }],
                },
                volume: null,
                storageConnection: { name: "Storage" },
                runs: [
                    run("logical", artifact()),
                    run("physical-unverified", artifact({ kind: "POSTGRES_PHYSICAL_FULL", sizeBytes: null })),
                    run(
                        "physical-verified",
                        artifact({
                            kind: "POSTGRES_PHYSICAL_INCREMENTAL",
                            sourceIdentityFingerprint: "fingerprint",
                            rawSizeBytes: null,
                            completedAt: null,
                            lastVerifiedAt: null,
                            restoreRuns: [],
                            verifications: [],
                        }),
                    ),
                    run("deleted", artifact({ deletedAt: finished })),
                    run("running", null, { status: "RUNNING", finishedAt: null, durationMs: null }),
                ],
            },
        ]);

        const [row] = await backupCatalogService.getRows("organization-1");

        expect(row).toMatchObject({
            appId: "app-1",
            appName: "Shop DB",
            projectName: "Shop",
            volumeId: undefined,
            fileStack: "shop",
            serverLost: true,
        });
        expect(row.runs[0]).toEqual({
            id: "logical",
            status: "COMPLETED",
            trigger: "SCHEDULE",
            createdAt: created.toISOString(),
            finishedAt: finished.toISOString(),
            errorMessage: null,
            attemptCount: 1,
            durationMs: 120_000,
            artifact: {
                id: "artifact-1",
                kind: "DATABASE_LOGICAL",
                restoreBlockedReason: undefined,
                latestBlockedReason: undefined,
                sizeBytes: "2048",
                rawSizeBytes: "4096",
                completedAt: finished.toISOString(),
                lastVerifiedAt: finished.toISOString(),
                restores: [
                    {
                        id: "restore-1",
                        status: "COMPLETED",
                        errorMessage: null,
                        createdAt: finished.toISOString(),
                        preRestoreArtifactId: undefined,
                        undoable: true,
                        targetAppId: "app-1",
                    },
                    // A restore that failed changed nothing, unless it left the database empty.
                    expect.objectContaining({ id: "FAILED-false", undoable: false }),
                    expect.objectContaining({ id: "FAILED-true", undoable: true }),
                    expect.objectContaining({ id: "CANCELLED-false", undoable: false }),
                    expect.objectContaining({ id: "CANCELLED-true", undoable: true }),
                ],
                verifications: [
                    {
                        id: "verification-1",
                        status: "PASSED",
                        createdAt: finished.toISOString(),
                        durationMs: undefined,
                        restoredSizeBytes: "1024",
                        tableCount: 3,
                        schemaCount: undefined,
                        restoreVerified: true,
                        errorMessage: "This Backup has 3 tables; the one before it had 4.",
                    },
                ],
            },
        });
        expect(row.runs[1].artifact).toMatchObject({
            sizeBytes: undefined,
            restoreBlockedReason: expect.stringContaining("can't be restored"),
        });
        expect(row.runs[2].artifact).toMatchObject({
            restoreBlockedReason: undefined,
            rawSizeBytes: undefined,
            completedAt: undefined,
            lastVerifiedAt: undefined,
        });
        expect(row.runs[3].artifact).toBeUndefined();
        expect(row.runs[4]).toMatchObject({ finishedAt: undefined, durationMs: undefined, artifact: undefined });
    });

    it("lists only the live schedules of Apps, as deleting one deletes its Backups", async () => {
        mocks.findPolicies.mockResolvedValue([]);

        await backupCatalogService.getAll("organization-1");

        expect(mocks.findPolicies).toHaveBeenLastCalledWith(
            expect.objectContaining({
                where: { organizationId: "organization-1", deletedAt: null, appId: { not: null } },
                orderBy: [{ enabled: "desc" }, { createdAt: "desc" }],
            }),
        );
    });
});

describe("Backups kept past their schedule's retention", () => {
    const day = (date: number) => new Date(`2026-09-${String(date).padStart(2, "0")}T02:00:00Z`);
    const unused = { restoreRuns: 0, safetyForRestores: 0, verifications: 0 };
    const backup = (id: string, date: number, artifact: Record<string, unknown> = {}) => ({
        id: `run-${id}`,
        status: "COMPLETED",
        createdAt: day(date),
        artifact: {
            id,
            kind: "DATABASE_LOGICAL",
            deletedAt: null,
            completedAt: day(date),
            parentArtifactId: null,
            lastVerifiedAt: null,
            restoreRuns: [],
            verifications: [],
            _count: unused,
            ...artifact,
        },
    });
    const schedule = (overrides: Record<string, unknown> = {}) => ({
        id: "policy-1",
        kind: "DATABASE_LOGICAL",
        appId: "app-1",
        environmentId: "environment-1",
        databaseEngine: "POSTGRESQL",
        volumeId: null,
        deletedAt: null,
        retentionMode: "COUNT",
        retentionCount: 2,
        storageConnection: { name: "Storage" },
        runs: [
            backup("newest", 9),
            backup("incremental", 8, { parentArtifactId: "base" }),
            backup("base", 7),
            backup("tested", 6, { lastVerifiedAt: day(6) }),
            backup("restoring", 5, { _count: { ...unused, restoreRuns: 1 } }),
            backup("saved-first", 4, { _count: { ...unused, safetyForRestores: 1 } }),
            backup("testing", 3, { _count: { ...unused, verifications: 1 } }),
            backup("old", 2),
            { id: "run-failed", status: "FAILED", createdAt: day(2), artifact: null },
            backup("deleted", 1, { deletedAt: day(9) }),
        ],
        ...overrides,
    });
    const reasons = (row: { runs: Array<{ artifact?: { id: string; pastRetention?: string } }> }) =>
        Object.fromEntries(
            row.runs.flatMap(({ artifact }) => (artifact ? [[artifact.id, artifact.pastRetention]] : [])),
        );

    it("says what keeps each Backup the schedule's count alone would delete, and which one goes next", async () => {
        mocks.findPolicies.mockResolvedValue([schedule()]);

        const [row] = await backupCatalogService.getRows("organization-1");

        expect(reasons(row)).toEqual({
            newest: undefined,
            incremental: undefined,
            base: "NEEDED",
            tested: "TESTED",
            restoring: "IN_USE",
            "saved-first": "IN_USE",
            testing: "IN_USE",
            old: "DUE",
        });
        const { include } = mocks.findPolicies.mock.lastCall?.[0] ?? {};
        expect(include.runs.include.artifact.include._count).toEqual({ select: BACKUP_USES });
    });

    it("says nothing for a deleted schedule, or one whose database is gone, which retention leaves alone", async () => {
        mocks.findPolicies.mockResolvedValue([
            schedule({ deletedAt: day(9) }),
            schedule({ id: "policy-2", appId: null }),
            schedule({ id: "policy-3", databaseEngine: null }),
        ]);

        const rows = await backupCatalogService.getRows("organization-1");

        expect(rows.flatMap((row) => Object.values(reasons(row))).filter(Boolean)).toEqual([]);
    });
});

describe("An App's Backups for the API", () => {
    const run = (patch: Record<string, unknown>) => ({
        id: "run-1",
        status: "COMPLETED",
        trigger: "SCHEDULED",
        createdAt: new Date("2026-09-27T03:00:00Z"),
        finishedAt: new Date("2026-09-27T03:01:00Z"),
        errorMessage: null,
        policy: { name: "db backups" },
        artifact: { sizeBytes: BigInt(2048), verifications: [{ status: "COMPLETED" }] },
        ...patch,
    });

    it("lists live schedules and the latest Backups still kept, with size and restore test", async () => {
        mocks.findPolicies.mockResolvedValue([
            {
                name: "db backups",
                kind: "DATABASE_LOGICAL",
                schedule: "0 3 * * *",
                enabled: true,
                storageConnection: { name: "r2" },
            },
        ]);
        mocks.findRuns.mockResolvedValue([
            run({}),
            run({ id: "run-0", status: "FAILED", errorMessage: "Compute offline.", artifact: null }),
            run({ id: "run-2", artifact: { sizeBytes: null, verifications: [{ status: "FAILED" }] } }),
        ]);
        const listed = await appBackupsService.list("org-1", "app-1");
        expect(listed.schedules).toEqual([
            {
                name: "db backups",
                kind: "DATABASE_LOGICAL",
                schedule: "0 3 * * *",
                enabled: true,
                storage: "r2",
                restorableUpTo: null,
            },
        ]);
        expect(
            listed.backups.map(({ id, sizeBytes, verified, error }) => ({ id, sizeBytes, verified, error })),
        ).toEqual([
            { id: "run-1", sizeBytes: 2048, verified: true, error: null },
            { id: "run-0", sizeBytes: null, verified: null, error: "Compute offline." },
            { id: "run-2", sizeBytes: null, verified: false, error: null },
        ]);
        expect(mocks.findRuns).toHaveBeenCalledWith(
            expect.objectContaining({
                where: {
                    policy: { organizationId: "org-1", appId: "app-1", deletedAt: null },
                    NOT: { artifact: { is: { deletedAt: { not: null } } } },
                },
            }),
        );
    });

    it("says up to when a Continuous PostgreSQL schedule is restorable", async () => {
        const completeUntil = new Date("2026-09-27T10:15:00Z");
        mocks.findTest.mockResolvedValue({ completeUntil });
        mocks.findPolicies.mockResolvedValue([
            {
                id: "POSTGRES_PHYSICAL",
                name: "continuous",
                kind: "POSTGRES_PHYSICAL",
                schedule: "0 * * * *",
                enabled: true,
                storageConnection: { name: "r2" },
            },
        ]);
        mocks.findRuns.mockResolvedValue([]);

        const listed = await appBackupsService.list("org-1", "app-1");

        expect(listed.schedules[0].restorableUpTo).toEqual(completeUntil);
        expect(mocks.findTest).toHaveBeenCalledWith(replayedTo);
    });

    it("finds one Backup of the App, and nothing of another App's", async () => {
        mocks.findRun.mockResolvedValueOnce(run({})).mockResolvedValueOnce(null);
        await expect(appBackupsService.get("org-1", "app-1", "run-1")).resolves.toMatchObject({ id: "run-1" });
        expect(mocks.findRun).toHaveBeenCalledWith(
            expect.objectContaining({ where: { id: "run-1", organizationId: "org-1", policy: { appId: "app-1" } } }),
        );
        await expect(appBackupsService.get("org-1", "app-2", "run-1")).resolves.toBeUndefined();
    });

    it("finds the data one of the App's Backups holds, for a Restore", async () => {
        mocks.findRun
            .mockResolvedValueOnce({ artifact: { id: "artifact-1" } })
            .mockResolvedValueOnce({ artifact: null })
            .mockResolvedValueOnce(null);
        await expect(appBackupsService.restoreSource("org-1", "app-1", "run-1")).resolves.toBe("artifact-1");
        expect(mocks.findRun).toHaveBeenCalledWith(
            expect.objectContaining({ where: { id: "run-1", organizationId: "org-1", policy: { appId: "app-1" } } }),
        );
        await expect(appBackupsService.restoreSource("org-1", "app-1", "run-2")).resolves.toBeUndefined();
        await expect(appBackupsService.restoreSource("org-1", "app-2", "run-1")).resolves.toBeUndefined();
    });

    it("shows a Restore of the App with the Backup it restored and the one taken first", async () => {
        const createdAt = new Date("2026-10-06T10:00:00Z");
        mocks.findRestore
            .mockResolvedValueOnce({
                id: "restore-1",
                status: "COMPLETED",
                preRestoreBackupRunId: "run-safety",
                createdAt,
                finishedAt: null,
                recoveredAt: null,
                completeUntil: null,
                recoveredLsn: null,
                stoppedLsn: null,
                recoveryMode: "RECOVERY_POINT",
                errorMessage: null,
                artifact: { runId: "run-1" },
            })
            .mockResolvedValueOnce(null);
        await expect(appBackupsService.getRestore("org-1", "app-1", "restore-1")).resolves.toEqual({
            id: "restore-1",
            backupId: "run-1",
            status: "COMPLETED",
            safetyBackupId: "run-safety",
            createdAt,
            finishedAt: null,
            recoveredAt: null,
            completeUntil: null,
            recoveredLsn: null,
            recoveredTo: null,
            error: null,
        });
        expect(mocks.findRestore).toHaveBeenCalledWith(
            expect.objectContaining({
                where: { id: "restore-1", organizationId: "org-1", targetAppId: "app-1", artifactId: { not: null } },
            }),
        );
        await expect(appBackupsService.getRestore("org-1", "app-2", "restore-1")).resolves.toBeUndefined();
    });

    it.each([
        ["0/3000028", "STOP"],
        [null, "ARCHIVE"],
    ])("says where a Restore to the latest data replayed to (stopped at %s)", async (stoppedLsn, recoveredTo) => {
        const recoveredAt = new Date("2026-12-09T16:49:59.120Z");
        mocks.findRestore.mockResolvedValueOnce({
            id: "restore-1",
            status: "COMPLETED",
            preRestoreBackupRunId: null,
            createdAt: recoveredAt,
            finishedAt: recoveredAt,
            recoveredAt,
            recoveredLsn: "0/3000028",
            stoppedLsn,
            recoveryMode: "LATEST",
            errorMessage: null,
            artifact: { runId: "run-1" },
        });
        await expect(appBackupsService.getRestore("org-1", "app-1", "restore-1")).resolves.toMatchObject({
            recoveredAt,
            recoveredLsn: "0/3000028",
            recoveredTo,
        });
    });
});

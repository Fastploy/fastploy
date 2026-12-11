import { ServiceException } from "@/shared/model/service.exception.model";
import { postgresBackupIdentity } from "./postgres-backup-identity.utils";

const mocks = vi.hoisted(() => ({
    resolveChain: vi.fn(),
    findPolicy: vi.fn(),
    getApp: vi.fn(),
    runCredentials: vi.fn(),
    archiveEnd: vi.fn(),
    holds: vi.fn(),
    running: vi.fn(),
    newerBackup: vi.fn(),
}));

vi.mock("../adapters/db.client", () => ({
    default: {
        client: {
            backupPolicy: { findFirst: mocks.findPolicy },
            replica: { count: mocks.running },
            backupArtifact: { findFirst: mocks.newerBackup },
        },
    },
}));
vi.mock("./postgres-physical-chain.service", async (importOriginal) => {
    const actual = await importOriginal<typeof import("./postgres-physical-chain.service")>();
    actual.default.resolve = mocks.resolveChain;
    return actual;
});
vi.mock("../apps/app.service", () => ({ default: { getExtendedForExecution: mocks.getApp } }));
vi.mock("./backup-storage.service", () => ({
    default: { runCredentials: mocks.runCredentials, archiveEnd: mocks.archiveEnd, holds: mocks.holds },
}));
vi.mock("../utils/crypto.utils", () => ({ CryptoUtils: { decrypt: (value: string) => value } }));

import postgresPhysicalRestoreService from "./postgres-physical-restore.service";

const organizationId = "organization-1";
const recoveryKey = "recovery-key";
const identity = { databaseName: "app", username: "app", password: "secret" };
const completedAt = new Date("2026-12-07T03:00:00.000Z");
const full = {
    id: "11111111-1111-4111-8111-111111111111",
    kind: "POSTGRES_PHYSICAL_FULL",
    objectKey: "organizations/organization-1/backup-policies/policy-1/runs/run-1/artifact.data",
    codec: "ZSTD",
    timelineId: "1",
    walEnd: "0/3000100",
    completedAt,
    rawSizeBytes: BigInt(40 * 1024 * 1024),
    walGeneration: 2,
    sourceIdentityFingerprint: postgresBackupIdentity(recoveryKey, identity),
    run: { policyId: "policy-1" },
};
const policy = {
    id: "policy-1",
    appId: "app-1",
    enabled: true,
    walGeneration: 2,
    encryptedRecoveryKey: recoveryKey,
    databaseVersion: "18",
};
const app = (patch: Record<string, unknown> = {}) => ({
    id: "app-1",
    appType: "POSTGRES",
    environmentId: "environment-1",
    replicas: 1,
    autoscalingEnabled: false,
    variables: { POSTGRES_DB: "app", POSTGRES_USER: "app", POSTGRES_PASSWORD: "secret" },
    appPorts: [{ port: 5432 }],
    appVolumes: [{ id: "volume-1", containerMountPath: "/var/lib/fp-postgres", sharedVolumeId: null }],
    ...patch,
});

describe("Continuous PostgreSQL restores", () => {
    beforeEach(() => {
        vi.clearAllMocks();
        mocks.resolveChain.mockResolvedValue([full]);
        mocks.findPolicy.mockResolvedValue(policy);
        mocks.holds.mockResolvedValue(true);
        mocks.running.mockResolvedValue(1);
        mocks.newerBackup.mockResolvedValue(null);
        mocks.getApp.mockResolvedValue(app());
        mocks.runCredentials.mockResolvedValue({
            endpoint: "https://storage.test",
            region: "auto",
            bucket: "backups",
            accessKey: "read",
            secretKey: "read",
            usePathStyle: true,
            skipTlsVerify: false,
        });
    });

    it("restores into the database's own Volume, to a time after the Backup", async () => {
        const targetTime = new Date("2026-12-07T04:00:00.000Z");
        await expect(
            postgresPhysicalRestoreService.plan(organizationId, full.id, "app-1", {
                mode: "POINT_IN_TIME",
                targetTime,
            }),
        ).resolves.toEqual({
            volumeId: "volume-1",
            environmentId: "environment-1",
            recoveryMode: "POINT_IN_TIME",
            recoveryTargetTime: targetTime,
        });
    });

    it.each([["another database", { appId: "app-2" }, "Restore into the database this Backup came from."]])(
        "refuses %s",
        async (_, policy, message) => {
            mocks.findPolicy.mockResolvedValue({ id: "policy-1", encryptedRecoveryKey: recoveryKey, ...policy });
            await expect(postgresPhysicalRestoreService.plan(organizationId, full.id, "app-1")).rejects.toThrow(
                message,
            );
        },
    );

    it("refuses a database whose credentials changed since the Backup, or a Backup without its identity", async () => {
        mocks.getApp.mockResolvedValue(app({ variables: { ...app().variables, POSTGRES_PASSWORD: "changed" } }));
        await expect(postgresPhysicalRestoreService.plan(organizationId, full.id, "app-1")).rejects.toThrow(
            "The database name, user or password changed",
        );
        mocks.getApp.mockResolvedValue(app());
        mocks.resolveChain.mockResolvedValue([{ ...full, sourceIdentityFingerprint: null }]);
        await expect(postgresPhysicalRestoreService.plan(organizationId, full.id, "app-1")).rejects.toThrow(
            "This Backup can't be restored",
        );
    });

    it("refuses a time before the Backup or in the future, and WAL replay of a Backup without a generation", async () => {
        for (const targetTime of [new Date(completedAt.getTime() - 1), new Date(Date.now() + 60_000)])
            await expect(
                postgresPhysicalRestoreService.plan(organizationId, full.id, "app-1", {
                    mode: "POINT_IN_TIME",
                    targetTime,
                }),
            ).rejects.toThrow("Choose a time after this Backup.");
        mocks.resolveChain.mockResolvedValue([{ ...full, walGeneration: null }]);
        await expect(
            postgresPhysicalRestoreService.plan(organizationId, full.id, "app-1", { mode: "LATEST" }),
        ).rejects.toThrow("This Backup has no WAL to replay.");
    });

    it.each([
        ["two replicas", { replicas: 2 }],
        ["autoscaling", { autoscalingEnabled: true }],
        [
            "a shared Volume",
            { appVolumes: [{ id: "v", containerMountPath: "/var/lib/fp-postgres", sharedVolumeId: "o" }] },
        ],
        ["no Volume", { appVolumes: [] }],
    ])("refuses a database with %s", async (_, patch) => {
        mocks.getApp.mockResolvedValue(app(patch));
        await expect(postgresPhysicalRestoreService.plan(organizationId, full.id, "app-1")).rejects.toThrow(
            "run one replica on its own Volume",
        );
    });

    describe("how far the archive reaches", () => {
        const reached = new Date("2026-12-07T04:00:00.400Z");
        const lost = { segment: "000000010000000000000004", since: new Date("2026-12-07T04:05:00Z") };
        const reaches = (recoveryMode: "LATEST" | "POINT_IN_TIME" | "RECOVERY_POINT", recoveryTargetTime?: Date) =>
            postgresPhysicalRestoreService.assertArchiveReaches(organizationId, full.id, {
                recoveryMode,
                recoveryTargetTime,
            });
        /** A stream that keeps up: its archive was confirmed a minute ago. */
        const live = () => ({ at: reached, confirmedAt: new Date(Date.now() - 60_000) });

        it("refuses a time after the last commit it restores, and names that one", async () => {
            mocks.archiveEnd.mockResolvedValue({ at: reached });

            await expect(reaches("POINT_IN_TIME", new Date("2026-12-07T04:00:01Z"))).rejects.toThrow(
                "The latest time this Backup restores to now is 7 Dec 2026, 04:00:00 UTC.",
            );
            await expect(reaches("POINT_IN_TIME", new Date("2026-12-07T04:00:00Z"))).resolves.toBeUndefined();
            expect(mocks.archiveEnd).toHaveBeenCalledWith(
                expect.objectContaining({ id: "policy-1" }),
                recoveryKey,
                2,
                expect.objectContaining({ timelineId: "1", walEnd: "0/3000100" }),
            );
        });

        it("names the Backup's own time when the archive holds no commit after it", async () => {
            mocks.archiveEnd.mockResolvedValue({});

            await expect(reaches("POINT_IN_TIME", reached)).rejects.toThrow("is 7 Dec 2026, 03:00:00 UTC.");
        });

        it("refuses the latest data only behind WAL that is lost, not behind WAL still to come", async () => {
            mocks.archiveEnd.mockResolvedValue({ ...live(), missing: { ...lost, since: new Date() } });
            await expect(reaches("LATEST")).resolves.toBeUndefined();

            mocks.archiveEnd.mockResolvedValue({ at: reached, missing: lost });
            await expect(reaches("LATEST")).rejects.toThrow(
                "WAL is missing from this database's archive, so this Backup restores no later than 7 Dec 2026, 04:00:00 UTC.",
            );
            await expect(reaches("POINT_IN_TIME", new Date("2026-12-07T04:10:00Z"))).rejects.toThrow(
                "WAL is missing from this database's archive, so the latest time",
            );
        });

        it("refuses when the archive cannot be read, and reads none for a Backup restored as it was taken", async () => {
            vi.spyOn(console, "warn").mockImplementation(() => undefined);
            mocks.archiveEnd.mockRejectedValue(new Error("The storage did not answer."));

            await expect(reaches("LATEST")).rejects.toThrow("The storage of this database's Backups can't be read");
            await expect(reaches("RECOVERY_POINT")).resolves.toBeUndefined();
        });

        it("takes a time an idle database's archive was confirmed until, long after its last commit", async () => {
            mocks.archiveEnd.mockResolvedValue({ at: reached, confirmedServerTime: new Date("2026-12-07T09:00:00Z") });

            await expect(reaches("POINT_IN_TIME", new Date("2026-12-07T08:59:00Z"))).resolves.toBeUndefined();
            await expect(reaches("POINT_IN_TIME", new Date("2026-12-07T09:00:01Z"))).rejects.toThrow(
                "The latest time this Backup restores to now is 7 Dec 2026, 09:00:00 UTC.",
            );
        });

        it("refuses the latest data from an older WAL generation, and names the choices that work", async () => {
            mocks.findPolicy.mockResolvedValue({ ...policy, walGeneration: 3 });
            mocks.archiveEnd.mockResolvedValue({ at: reached, confirmedAt: reached });
            await expect(reaches("LATEST")).rejects.toThrow(
                "The database's data was replaced, or some of its WAL was lost, after this Backup, so it can't restore the latest data. Restore to a specific time up to 7 Dec 2026, 04:00:00 UTC, or take a new Backup and restore the latest data from that one. Nothing was stopped or changed.",
            );

            mocks.newerBackup.mockResolvedValue({ completedAt: new Date("2026-12-07T06:00:00Z") });
            await expect(reaches("LATEST")).rejects.toThrow(
                "or restore the latest data from the Backup of 7 Dec 2026, 06:00:00 UTC.",
            );
            await expect(reaches("POINT_IN_TIME", new Date("2026-12-07T04:00:00Z"))).resolves.toBeUndefined();
        });

        it("refuses the latest data while its continuous backups are paused", async () => {
            mocks.findPolicy.mockResolvedValue({ ...policy, enabled: false });
            mocks.archiveEnd.mockResolvedValue(live());

            await expect(reaches("LATEST")).rejects.toThrow("Continuous backups of this database are paused");
        });

        it("refuses the latest data of a running database whose stream fell behind, not of one that stopped", async () => {
            mocks.archiveEnd.mockResolvedValue({ at: reached });
            await expect(reaches("LATEST")).rejects.toThrow("to hold its newest writes yet");

            mocks.archiveEnd.mockResolvedValue({ at: reached, confirmedAt: new Date("2026-12-07T04:00:30Z") });
            await expect(reaches("LATEST")).rejects.toThrow("since 7 Dec 2026, 04:00:30 UTC");

            mocks.running.mockResolvedValue(0);
            await expect(reaches("LATEST")).resolves.toBeUndefined();
        });

        it("refuses the latest data when part of its chain is gone or its storage gives no credential", async () => {
            mocks.archiveEnd.mockResolvedValue(live());
            mocks.holds.mockResolvedValue(false);
            await expect(reaches("LATEST")).rejects.toThrow("Part of this Backup is missing from its storage.");
            expect(mocks.holds).toHaveBeenCalledWith(expect.objectContaining({ id: "policy-1" }), [full.objectKey]);

            mocks.runCredentials.mockRejectedValue(new ServiceException("Name a role on the Storage Connection."));
            await expect(reaches("LATEST")).rejects.toThrow("Name a role on the Storage Connection.");
        });
    });

    it("gives the runner the chain, the WAL of the Backup's generation and the new Volume, as PostgreSQL's user", async () => {
        const restore = {
            id: "restore-1",
            organizationId,
            computeId: "compute-1",
            targetEnvironmentId: "environment-1",
            artifactId: full.id,
            recoveryMode: "POINT_IN_TIME",
            recoveryTargetTime: new Date("2026-12-07T04:00:00.000Z"),
        };
        const spec = await postgresPhysicalRestoreService.taskSpec(restore as never, "/fastploy/volume", "app-1");
        expect(spec).toMatchObject({
            action: "PHYSICAL_RESTORE",
            runId: "restore-1",
            artifactId: full.id,
            volume: { path: "/fastploy/volume" },
            physicalRestore: {
                includeWal: true,
                walObjectPrefix: "organizations/organization-1/backup-policies/policy-1/runs/wal/2",
                recoveryTargetTime: "2026-12-07T04:00:00.000Z",
                ownerUid: 70,
                ownerGid: 70,
            },
        });
        expect(mocks.runCredentials).toHaveBeenCalledWith(
            expect.objectContaining({ id: "policy-1" }),
            "RESTORE",
            "restore-1",
            "app-1",
        );

        const asTaken = await postgresPhysicalRestoreService.taskSpec(
            { ...restore, recoveryMode: "RECOVERY_POINT", recoveryTargetTime: null } as never,
            "/fastploy/volume",
            "app-1",
        );
        expect(asTaken.physicalRestore).toMatchObject({ includeWal: false });
        expect(asTaken.physicalRestore?.walObjectPrefix).toBeUndefined();
        expect(asTaken.physicalRestore?.savedVolumePath).toBeUndefined();

        const latest = await postgresPhysicalRestoreService.taskSpec(
            { ...restore, recoveryMode: "LATEST", recoveryTargetTime: null } as never,
            "/fastploy/volume",
            "app-1",
            "/fastploy/saved",
        );
        expect(latest.physicalRestore).toMatchObject({ includeWal: true, savedVolumePath: "/fastploy/saved" });
        expect(latest.physicalRestore?.recoveryTargetTime).toBeUndefined();
    });
});

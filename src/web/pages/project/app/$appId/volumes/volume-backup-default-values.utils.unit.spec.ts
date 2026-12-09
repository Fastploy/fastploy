import type { AppVolume, BackupPolicy, ObjectStorageConnection } from "@prisma/client";
import { getVolumeBackupDefaultValues } from "./volume-backup-default-values.utils";

describe("getVolumeBackupDefaultValues", () => {
    it("preserves an existing Backup Policy", () => {
        const policy = {
            id: "policy-1",
            kind: "VOLUME",
            name: "Production volume",
            retentionCount: 7,
            retentionMode: "COUNT",
            schedule: "0 3 * * *",
            storageConnectionId: "storage-1",
            volumeId: "volume-1",
        } as BackupPolicy;

        expect(
            getVolumeBackupDefaultValues({
                appId: "app-1",
                backupPolicy: policy,
                databaseApp: false,
                storageConnections: [],
                volumes: [],
            }),
        ).toEqual(
            expect.objectContaining({
                id: "policy-1",
                kind: "VOLUME",
                name: "Production volume",
                retentionCount: 7,
                retentionMode: "COUNT",
                schedule: "0 3 * * *",
                storageConnectionId: "storage-1",
                volumeId: "volume-1",
            }),
        );
    });

    it("backs databases up to Fastploy Backups and Volumes to the only own bucket", () => {
        const storageConnections = [
            { id: "fastploy", managed: true },
            { id: "own", managed: false },
        ] as ObjectStorageConnection[];
        const defaults = (databaseApp: boolean) =>
            getVolumeBackupDefaultValues({ appId: "app-1", databaseApp, storageConnections, volumes: [] })
                .storageConnectionId;
        expect(defaults(true)).toBe("fastploy");
        expect(defaults(false)).toBe("own");
    });

    it("preserves GFS retention values for an existing database policy", () => {
        const policy = {
            id: "policy-1",
            kind: "DATABASE_LOGICAL",
            name: "Production database",
            retentionMode: "GFS",
            keepHourly: 24,
            keepDaily: 7,
            keepWeekly: 4,
            keepMonthly: 12,
            keepYearly: 3,
            schedule: "0 * * * *",
            storageConnectionId: "storage-1",
        } as BackupPolicy;

        expect(
            getVolumeBackupDefaultValues({
                appId: "app-1",
                backupPolicy: policy,
                databaseApp: true,
                storageConnections: [],
                volumes: [],
            }),
        ).toEqual(
            expect.objectContaining({
                retentionMode: "GFS",
                keepHourly: 24,
                keepDaily: 7,
                keepWeekly: 4,
                keepMonthly: 12,
                keepYearly: 3,
            }),
        );
    });

    it("selects the only available connection and volume", () => {
        expect(
            getVolumeBackupDefaultValues({
                appId: "app-1",
                databaseApp: false,
                storageConnections: [{ id: "storage-1" }] as ObjectStorageConnection[],
                volumes: [{ id: "volume-1" }] as AppVolume[],
            }),
        ).toEqual(
            expect.objectContaining({
                appId: "app-1",
                kind: "VOLUME",
                storageConnectionId: "storage-1",
                volumeId: "volume-1",
            }),
        );
    });

    it("tests a database's Backups after each one and a Volume's every week, keeping what a schedule chose", () => {
        const defaults = (databaseApp: boolean, backupPolicy?: Partial<BackupPolicy>) => {
            const { verificationMode, verificationSchedule } = getVolumeBackupDefaultValues({
                appId: "app-1",
                databaseApp,
                backupPolicy: backupPolicy as BackupPolicy | undefined,
                storageConnections: [],
                volumes: [],
            });
            return { verificationMode, verificationSchedule };
        };
        expect(defaults(true)).toEqual({ verificationMode: "AFTER_BACKUP", verificationSchedule: undefined });
        expect(defaults(false)).toEqual({ verificationMode: "SCHEDULED", verificationSchedule: "30 4 * * 0" });
        expect(defaults(false, { verificationMode: "MANUAL" })).toEqual({
            verificationMode: "MANUAL",
            verificationSchedule: undefined,
        });
        expect(defaults(true, { verificationMode: "SCHEDULED", verificationSchedule: "0 5 * * 0" })).toEqual({
            verificationMode: "SCHEDULED",
            verificationSchedule: "0 5 * * 0",
        });
        expect(defaults(false, { verificationMode: "AFTER_BACKUP" })).toEqual({
            verificationMode: "AFTER_BACKUP",
            verificationSchedule: undefined,
        });
    });

    it("leaves ambiguous selections empty", () => {
        const result = getVolumeBackupDefaultValues({
            appId: "app-1",
            databaseApp: true,
            storageConnections: [{ id: "storage-1" }, { id: "storage-2" }] as ObjectStorageConnection[],
            volumes: [{ id: "volume-1" }, { id: "volume-2" }] as AppVolume[],
        });

        expect(result).toEqual(
            expect.objectContaining({ kind: "DATABASE_LOGICAL", storageConnectionId: "", volumeId: undefined }),
        );
    });
});

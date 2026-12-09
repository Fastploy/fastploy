import { missedBackupSlot } from "./backup-overdue.utils";

const created = new Date("2026-09-01T00:00:00Z");
const at = (iso: string) => new Date(iso);

describe("missedBackupSlot", () => {
    it("gives a daily Backup six hours to finish", () => {
        const lastNight = at("2026-09-26T03:00:05Z");
        expect(missedBackupSlot("0 3 * * *", created, lastNight, at("2026-09-27T08:59:00Z"))).toBeUndefined();
        expect(missedBackupSlot("0 3 * * *", created, lastNight, at("2026-09-27T09:01:00Z"))).toEqual(
            at("2026-09-27T03:00:00Z"),
        );
        expect(missedBackupSlot("0 3 * * *", created, at("2026-09-27T03:40:00Z"), at("2026-09-27T09:01:00Z"))).toBe(
            undefined,
        );
    });

    it("gives frequent Backups an hour, and hourly ones one interval", () => {
        const now = at("2026-09-27T12:31:00Z");
        expect(missedBackupSlot("*/10 * * * *", created, at("2026-09-27T11:31:00Z"), now)).toBeUndefined();
        expect(missedBackupSlot("*/10 * * * *", created, at("2026-09-27T11:20:00Z"), now)).toEqual(
            at("2026-09-27T11:30:00Z"),
        );
        expect(missedBackupSlot("0 * * * *", created, at("2026-09-27T10:00:10Z"), now)).toEqual(
            at("2026-09-27T11:00:00Z"),
        );
    });

    it("counts a schedule that never produced a Backup, but not before its first slot", () => {
        expect(missedBackupSlot("0 3 * * *", created, undefined, at("2026-09-27T10:00:00Z"))).toEqual(
            at("2026-09-27T03:00:00Z"),
        );
        const fresh = at("2026-09-27T05:00:00Z");
        expect(missedBackupSlot("0 3 * * *", fresh, undefined, at("2026-09-27T10:00:00Z"))).toBeUndefined();
    });
});

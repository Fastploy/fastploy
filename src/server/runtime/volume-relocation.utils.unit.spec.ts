import {
    archiveLagged,
    archiveLaggedWords,
    bestTarget,
    chooseSource,
    lastCommitWords,
    lostWindowWords,
    oldestDataTime,
} from "@/server/runtime/volume-relocation.utils";

const t0 = new Date("2026-12-07T14:05:00.000Z");
const at = (iso: string) => new Date(`2026-12-07T${iso}.000Z`);

describe("chooseSource", () => {
    const volume = { artifactId: "volume", at: at("03:30:00") };
    const logical = { artifactId: "logical", at: at("04:00:00") };
    const continuous = { artifactId: "continuous", at: at("12:00:00") };

    it("takes a Continuous PostgreSQL archive before any Backup", () => {
        expect(chooseSource({ continuous, volume, logical })).toEqual({ kind: "CONTINUOUS", ...continuous });
    });

    it("takes the newer of the Volume Backup and the logical Backup", () => {
        expect(chooseSource({ volume, logical })).toEqual({ kind: "DATABASE_BACKUP", ...logical });
        expect(chooseSource({ volume: { ...volume, at: at("05:00:00") }, logical })).toMatchObject({
            kind: "VOLUME_BACKUP",
        });
        expect(chooseSource({ logical })).toMatchObject({ kind: "DATABASE_BACKUP" });
        expect(chooseSource({ volume })).toMatchObject({ kind: "VOLUME_BACKUP" });
    });

    it("starts the Volume empty without a Backup", () => {
        expect(chooseSource({})).toEqual({ kind: "EMPTY", artifactId: null, at: null });
    });
});

describe("archiveLagged", () => {
    it("relocates only an archive that ends less than 5 minutes before T0", () => {
        expect(archiveLagged(t0, at("14:00:01"))).toBe(false);
        expect(archiveLagged(t0, at("14:06:00"))).toBe(false);
        expect(archiveLagged(t0, at("14:00:00"))).toBe(true);
        expect(archiveLagged(t0, undefined)).toBe(true);
    });

    it("says where the archive ends, or that it holds nothing", () => {
        expect(archiveLaggedWords("web-2", t0, at("13:58:10"))).toBe(
            "Fastploy did not restore it on another Server by itself: its archive ends at 7 Dec 2026, 13:58:10 UTC, more than 5 minutes before web-2 was lost at 7 Dec 2026, 14:05:00 UTC, so writes may be missing from it.",
        );
        expect(archiveLaggedWords("web-2", t0, undefined)).toContain("its archive holds no WAL yet");
    });
});

describe("lastCommitWords", () => {
    it("states the last replayed commit", () => {
        expect(lastCommitWords(at("14:02:11"))).toBe(
            "Data up to 7 Dec 2026, 14:02:11 UTC; writes after it never reached the archive.",
        );
        expect(lastCommitWords(null)).toBe("Its last replayed commit is not known.");
    });
});

describe("lostWindowWords", () => {
    it("names the writes the restore cannot bring back and warns the Server may still take writes", () => {
        expect(lostWindowWords("web-2", t0, at("03:30:00"), false)).toBe(
            "Writes made after 7 Dec 2026, 03:30:00 UTC are not in them. web-2 was lost at 7 Dec 2026, 14:05:00 UTC; if it is only unreachable, it may still be taking writes, which are kept apart on it and never merged.",
        );
        expect(lostWindowWords("web-2", t0, null, true)).toMatch(/^Every write to a Volume without a Backup is lost/);
    });
});

describe("oldestDataTime", () => {
    it("is the oldest time, and unknown when a Volume starts empty", () => {
        expect(oldestDataTime([at("05:00:00"), at("03:30:00")])).toEqual(at("03:30:00"));
        expect(oldestDataTime([at("05:00:00"), null])).toBeNull();
        expect(oldestDataTime([])).toBeNull();
    });
});

describe("bestTarget", () => {
    it("takes the Server with room and the most of it", () => {
        const targets = [
            { id: "b", refusal: null, roomBytes: 10 },
            { id: "a", refusal: null, roomBytes: 10 },
            { id: "c", refusal: "full", roomBytes: 100 },
            { id: "d", refusal: null, roomBytes: 5 },
        ];
        expect(bestTarget(targets)?.id).toBe("a");
        expect(bestTarget([{ id: "c", refusal: "full", roomBytes: 100 }])).toBeUndefined();
    });
});

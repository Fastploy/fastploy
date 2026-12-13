import {
    archiveLagged,
    archiveLaggedWords,
    bestTarget,
    chooseSource,
    lostWindowWords,
    newestTime,
    noTargetWords,
    oldestDataTime,
    relocationTurn,
    relocationTurnWords,
    relocationWaitWords,
    restoredDataWords,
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
    it.each([
        ["an idle database's, confirmed until just before the loss", "14:04:20", "13:05:00", false],
        ["one that went on after the Server's last renewal", "14:06:00", "14:06:10", false],
        ["one confirmed 5 minutes before the loss", "14:00:00", "13:59:00", true],
        ["one no longer confirmed, though it holds a recent commit", "13:40:00", "14:04:59", true],
    ])("goes by when its stream confirmed the archive: %s", (_, confirmedAt, lastCommitAt, lagged) => {
        expect(archiveLagged(t0, { confirmedAt: at(confirmedAt), lastCommitAt: at(lastCommitAt) })).toBe(lagged);
    });

    it("lags when nothing confirmed it", () => {
        expect(archiveLagged(t0, { confirmedAt: null, lastCommitAt: at("14:04:59") })).toBe(true);
    });

    it("says until when its Backups were confirmed, and apart from it the last commit they hold", () => {
        expect(archiveLaggedWords("web-2", t0, { confirmedAt: at("13:58:10"), lastCommitAt: at("13:40:00") })).toBe(
            "Fastploy did not restore it on another Server by itself: its Backups were last confirmed to hold every write at 7 Dec 2026, 13:58:10 UTC, more than 5 minutes before web-2 was lost at 7 Dec 2026, 14:05:00 UTC, so later writes may be missing from them. The last commit they hold was made at 7 Dec 2026, 13:40:00 UTC.",
        );
        expect(archiveLaggedWords("web-2", t0, { confirmedAt: null, lastCommitAt: null })).toBe(
            "Fastploy did not restore it on another Server by itself: nothing confirmed that its Backups hold every write made before web-2 was lost at 7 Dec 2026, 14:05:00 UTC, so later writes may be missing from them.",
        );
    });
});

describe("restoredDataWords", () => {
    const upTo = "Data up to 7 Dec 2026, 14:02:11 UTC; its Backups could not restore the writes after it.";

    it("states until when the data is whole, and its last commit when that is older", () => {
        const until = at("14:02:11");
        expect(restoredDataWords({ completeUntil: until, lastCommitAt: until })).toBe(upTo);
        expect(restoredDataWords({ completeUntil: null, lastCommitAt: until })).toBe(upTo);
        expect(restoredDataWords({ completeUntil: until, lastCommitAt: null })).toBe(upTo);
        expect(restoredDataWords({ completeUntil: until, lastCommitAt: at("13:05:00") })).toBe(
            `${upTo} Its last commit was made at 7 Dec 2026, 13:05:00 UTC.`,
        );
        expect(restoredDataWords({ completeUntil: null, lastCommitAt: null })).toBe(
            "Its last replayed commit is not known.",
        );
    });
});

describe("lostWindowWords", () => {
    it("names the writes the restore cannot bring back and warns the Server may still take writes", () => {
        const loss = { server: "web-2", lostAt: t0, dataUpTo: at("03:30:00"), lastCommitAt: null, empty: false };
        expect(lostWindowWords(loss)).toBe(
            "Writes made after 7 Dec 2026, 03:30:00 UTC are not in them. web-2 was lost at 7 Dec 2026, 14:05:00 UTC; if it is only unreachable, it may still be taking writes, which are kept apart on it and never merged.",
        );
        expect(lostWindowWords({ ...loss, lastCommitAt: at("02:00:00") })).toContain(
            "are not in them; the last one they hold was made at 7 Dec 2026, 02:00:00 UTC. web-2",
        );
        expect(lostWindowWords({ ...loss, dataUpTo: null, empty: true })).toMatch(
            /^Every write to a Volume without a Backup is lost/,
        );
    });
});

describe("newestTime", () => {
    it("is the latest of the times known", () => {
        expect(newestTime([undefined, at("03:30:00"), at("05:00:00"), null])).toEqual(at("05:00:00"));
        expect(newestTime([null, undefined])).toBeNull();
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

describe("relocationTurn", () => {
    const now = at("15:00:00");
    const failed = (finishedAt: Date, kind = "AUTOMATIC") => ({
        kind,
        phase: "FAILED",
        error: `Failed at ${finishedAt.toISOString()}.`,
        finishedAt,
        restores: [{ volumePhase: "CREATING" }],
    });

    it("tries a database with no restore elsewhere yet, or only failed ones a person started", () => {
        expect(relocationTurn([], now)).toEqual({ kind: "TRY" });
        expect(relocationTurn([failed(at("14:59:00"), "RESTORE")], now)).toEqual({ kind: "TRY" });
    });

    it("ends once a restore is under way or swapped, or the archive lagged", () => {
        const open = { ...failed(at("14:00:00")), phase: "RESTORING", finishedAt: null };
        const swappedThenFailed = { ...failed(at("14:00:00")), restores: [{ volumePhase: "SWAPPED" }] };
        const lagged = { ...failed(at("14:00:00")), restores: [] };
        for (const recovery of [open, swappedThenFailed, lagged])
            expect(relocationTurn([failed(at("13:00:00")), recovery], now)).toEqual({ kind: "DONE" });
    });

    it("tries again later after each failure, from 5 minutes up to an hour", () => {
        expect(relocationTurn([failed(at("14:57:00"))], now)).toEqual({
            kind: "WAIT",
            at: at("15:02:00"),
            error: "Failed at 2026-12-07T14:57:00.000Z.",
        });
        expect(relocationTurn([failed(at("14:55:00"))], now)).toEqual({ kind: "TRY" });
        expect(relocationTurn([failed(at("14:00:00")), failed(at("14:51:00"))], now)).toMatchObject({
            kind: "WAIT",
            at: at("15:01:00"),
        });
        const four = [at("10:00:00"), at("11:00:00"), at("12:00:00"), at("14:30:00")].map((time) => failed(time));
        expect(relocationTurn(four, now)).toMatchObject({ kind: "WAIT", at: at("15:10:00") });
    });

    it("stops after its last try and says why", () => {
        const five = ["10", "11", "12", "13", "14"].map((hour) => failed(at(`${hour}:00:00`)));
        expect(relocationTurn(five, now)).toEqual({ kind: "STOPPED", tries: 5, error: five[4]?.error });
    });
});

describe("relocationTurnWords", () => {
    it("says when Fastploy tries again, or that it stopped", () => {
        expect(relocationTurnWords({ kind: "WAIT", at: at("15:02:00"), error: "The Server was lost." })).toBe(
            "Restoring it on another Server by itself failed: The Server was lost. Fastploy tries again at 7 Dec 2026, 15:02:00 UTC.",
        );
        expect(relocationTurnWords({ kind: "STOPPED", tries: 5, error: null })).toBe(
            "Restoring it on another Server by itself failed 5 times, so Fastploy stopped trying: no reason was given.",
        );
        expect(relocationTurnWords({ kind: "TRY" })).toBeUndefined();
        expect(relocationTurnWords({ kind: "DONE" })).toBeUndefined();
    });
});

describe("noTargetWords", () => {
    const GIB = 1024 ** 3;

    it("names the room a database needs and the most any Server has", () => {
        const targets = [
            { name: "web-3", roomBytes: 2 * GIB },
            { name: "web-4", roomBytes: null },
            { name: "web-5", roomBytes: 2.8 * GIB },
        ];
        expect(noTargetWords("web-2", 10 * GIB, targets)).toBe(
            "No Server that confirmed web-2 is gone has room for its 10 GB of Volumes (the most room is 2.8 GB, on web-5). Fastploy restores it on another Server by itself once one has: delete Volumes on another Server, or add a Server.",
        );
        expect(noTargetWords("web-2", 10 * GIB, [])).toMatch(
            /^No Server that confirmed web-2 is gone has room for its 10 GB of Volumes\. /,
        );
    });

    it("says a Server with room cannot take it now", () => {
        expect(noTargetWords("web-2", 10 * GIB, [{ name: "web-3", roomBytes: 12 * GIB }])).toMatch(
            /^No Server that confirmed web-2 is gone can take it now: those with room are not connected/,
        );
    });
});

describe("relocationWaitWords", () => {
    it("says when the database moves by itself", () => {
        expect(relocationWaitWords("server-1", at("15:12:00"))).toBe(
            "If server-1 is still gone at 7 Dec 2026, 15:12 UTC, Fastploy then restores the database on another Server by itself from its latest Backups.",
        );
    });
});

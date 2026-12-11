import { readFileSync } from "node:fs";
import { holdsWal, isHole, lsnValue, tipSegment, usableWal, type WalTip } from "./wal-archive.utils";

type ArchiveCase = {
    name: string;
    tip: WalTip;
    files: { name: string; receivedAt: string; parentTimeline?: number; switchLsn?: string; reachedLsn?: string }[];
    usable: string[];
    missing?: { segment: string; since: string };
    holds?: { timelineId: number; lsn: string; held: boolean }[];
};

const cases = JSON.parse(
    readFileSync("backup-runner/internal/physicalpostgres/testdata/wal-archives.json", "utf8"),
) as ArchiveCase[];

describe("usableWal", () => {
    it.each(cases)("selects what the runner does: $name", ({ tip, files, usable, missing }) => {
        const selected = usableWal(
            files.map((file) => ({ ...file, receivedAt: new Date(file.receivedAt) })),
            tip,
        );

        expect(selected.files.map(({ name }) => name)).toEqual(usable);
        expect(selected.missing).toEqual(missing && { segment: missing.segment, since: new Date(missing.since) });
    });

    it("selects nothing for a Backup without a WAL position", () => {
        expect(usableWal([], { timelineId: "1", walEnd: "" })).toEqual({ files: [] });
    });
});

describe("holdsWal", () => {
    const positions = cases.flatMap(({ name, tip, files, holds = [] }) =>
        holds.map((position) => ({ name, tip, files, ...position })),
    );

    it.each(positions)("is $held for $lsn on timeline $timelineId, as the runner says: $name", (position) => {
        const { tip, files, held, ...at } = position;
        const usable = usableWal(
            files.map((file) => ({ ...file, receivedAt: new Date(file.receivedAt) })),
            tip,
        );

        expect(holdsWal(usable.files, tip, at)).toBe(held);
    });

    it("is false for a position that is none", () => {
        expect(holdsWal([], { timelineId: "1", walEnd: "0/3000100" }, { timelineId: 1, lsn: "" })).toBe(false);
    });
});

describe("tipSegment", () => {
    it("is the segment that holds the last WAL of the Backup", () => {
        expect(tipSegment({ timelineId: "10", walEnd: "1/02000120" })).toBe("0000000A0000000100000002");
        expect(tipSegment({ timelineId: "1", walEnd: "0/04000000" })).toBe("000000010000000000000003");
        expect(tipSegment({ timelineId: "", walEnd: "0/04000000" })).toBeUndefined();
    });
});

describe("isHole", () => {
    it("holds once a segment is missing for over 15 minutes after WAL behind it arrived", () => {
        const missing = { segment: "000000010000000000000004", since: new Date("2026-07-18T12:00:00Z") };
        expect(isHole(missing, new Date("2026-07-18T12:15:00Z"))).toBe(false);
        expect(isHole(missing, new Date("2026-07-18T12:15:01Z"))).toBe(true);
        expect(isHole(undefined, new Date("2026-07-18T12:15:01Z"))).toBe(false);
    });
});

describe("lsnValue", () => {
    it("orders LSNs across their high and low halves, and refuses anything else", () => {
        expect(lsnValue("0/16B3748")).toBe(BigInt(0x16b3748));
        expect(lsnValue("1/0")).toBe(BigInt(2) ** BigInt(32));
        for (const invalid of ["", "16B3748", "0/", "0/1/2", "x/1", "0/123456789"])
            expect(lsnValue(invalid)).toBeUndefined();
    });
});

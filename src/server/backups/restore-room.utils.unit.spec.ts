import {
    chainRestoreBytes,
    chooseTestServer,
    dumpRestoreBytes,
    emptyDatabaseBytes,
    volumeRestoreBytes,
    walBytesFrom,
} from "./restore-room.utils";

const MIB = 1024 ** 2;
const GIB = 1024 ** 3;

describe("the room a restore needs", () => {
    it("restores a dump into what its database takes, a tenth more, and room for its WAL", () => {
        const volume = { allocatedBytes: 10 * GIB, imageBytes: 50 * GIB };
        expect(dumpRestoreBytes({ dumpBytes: 2 * GIB, volume, measuredBytes: 1 * GIB })).toBe(13 * GIB);
    });

    it("takes no more for a dump than its database's Volume holds, and all of it when nothing was reported", () => {
        const volume = { allocatedBytes: 50 * GIB, imageBytes: 50 * GIB };
        expect(dumpRestoreBytes({ dumpBytes: 0, volume, measuredBytes: null })).toBe(52 * GIB);
        expect(
            dumpRestoreBytes({ dumpBytes: 0, volume: { ...volume, allocatedBytes: null }, measuredBytes: null }),
        ).toBe(52 * GIB);
    });

    it("judges a database without a Volume by its latest Test restore, or by its dump", () => {
        expect(dumpRestoreBytes({ dumpBytes: GIB, volume: null, measuredBytes: 10 * GIB })).toBe(17 * GIB);
        expect(dumpRestoreBytes({ dumpBytes: GIB, volume: null, measuredBytes: null })).toBe(10 * GIB);
    });

    const step = (rawGib: number, databaseGib: number | null) => ({
        rawSizeBytes: BigInt(rawGib * GIB),
        fileBytes: databaseGib === null ? null : BigInt(databaseGib * GIB),
    });

    it("unpacks one full PostgreSQL Backup into its own size and a little more", () => {
        expect(chainRestoreBytes({ chain: [step(10, 10)], walBytes: 0 }, 50 * GIB)).toBe(10.75 * GIB);
    });

    it("holds the database and one incremental Backup at a time, never the whole chain", () => {
        const chain = [step(20, 20), step(4, 22), step(10, 24), step(6, 24)];
        expect(chainRestoreBytes({ chain, walBytes: 0 }, 100 * GIB)).toBeCloseTo(33.85 * GIB, -7);
    });

    it("takes the chain for a database whose size was not recorded, and never more than its Volume", () => {
        const chain = [step(20, null), step(4, null), step(10, null)];
        expect(chainRestoreBytes({ chain, walBytes: 0 }, 100 * GIB)).toBeCloseTo(35.95 * GIB, -7);
        expect(chainRestoreBytes({ chain, walBytes: 0 }, 22 * GIB)).toBeCloseTo(33.85 * GIB, -7);
        expect(chainRestoreBytes({ chain, walBytes: 0 }, null)).toBeCloseTo(35.95 * GIB, -7);
    });

    it("holds the WAL it replays beside what that grows the database to, no larger than its Volume", () => {
        const chain = [step(20, 20), step(4, 20)];
        expect(chainRestoreBytes({ chain, walBytes: 8 * GIB }, 100 * GIB)).toBeCloseTo(38.05 * GIB, -7);
        expect(chainRestoreBytes({ chain, walBytes: 8 * GIB }, 22 * GIB)).toBeCloseTo(31.75 * GIB, -7);
    });

    it("gives an empty database room for its dump, the WAL that writes and MySQL's log of every row", () => {
        const volume = { allocatedBytes: 9 * GIB, imageBytes: 10 * GIB };
        expect(emptyDatabaseBytes({ dumpBytes: 3 * GIB, engine: "POSTGRESQL" }, volume)).toBeCloseTo(11.9 * GIB, -7);
        expect(emptyDatabaseBytes({ dumpBytes: 3 * GIB, engine: "MYSQL" }, volume)).toBeCloseTo(14.9 * GIB, -7);
        expect(
            emptyDatabaseBytes({ dumpBytes: 0, engine: "POSTGRESQL" }, { allocatedBytes: null, imageBytes: GIB }),
        ).toBe(2 * GIB);
    });

    it("gives a Volume's files their blocks, and never more than the Volume they came from", () => {
        expect(volumeRestoreBytes({ fileBytes: BigInt(0), fileCount: 0, excessBytes: null }, 100 * GIB)).toBe(
            512 * MIB,
        );
        expect(volumeRestoreBytes({ fileBytes: BigInt(0), fileCount: 131_072, excessBytes: null }, 100 * GIB)).toBe(
            1536 * MIB,
        );
        expect(volumeRestoreBytes({ fileBytes: BigInt(90 * GIB), fileCount: 1, excessBytes: null }, 90 * GIB)).toBe(
            90 * GIB,
        );
        expect(volumeRestoreBytes({ fileBytes: null, fileCount: null, excessBytes: null }, 90 * GIB)).toBe(90 * GIB);
    });

    it("gives files that shared blocks on their Volume blocks of their own", () => {
        const shared = { fileBytes: BigInt(14 * GIB), fileCount: 2, excessBytes: BigInt(4 * GIB) };
        expect(volumeRestoreBytes(shared, 10 * GIB)).toBeCloseTo(14.2 * GIB, -7);
    });

    it("counts each WAL segment from a Backup's end on once, partial or finished, on every timeline", () => {
        const record = (name: string) => `organizations/o/backup-policies/p/runs/wal/2/${name}.wal.json`;
        expect(
            walBytesFrom(
                [
                    record("0000000100000000000000FE"),
                    record("0000000100000000000000FF"),
                    record("000000010000000100000000"),
                    record("000000010000000100000001.partial"),
                    record("000000010000000100000001"),
                    record("000000020000000100000001"),
                    record("00000002.history"),
                    record("000000010000000100000000").replace(".wal.json", ".parts"),
                ],
                "0/FF000028",
            ),
        ).toBe(4 * 16 * MIB);
    });
});

describe("chooseTestServer", () => {
    const server = (id: string, roomGib: number, testingGib = 0) => ({
        id,
        name: id.toUpperCase(),
        roomBytes: roomGib * GIB,
        testingBytes: testingGib * GIB,
    });

    it("takes the first Server with room", () => {
        expect(chooseTestServer([server("a", 5), server("b", 20), server("c", 90)], 12 * GIB)).toEqual({
            serverId: "b",
        });
    });

    it("waits while only other Test restores take the room", () => {
        expect(chooseTestServer([server("a", 5), server("b", 4, 10)], 12 * GIB)).toEqual({
            wait: "Waiting for other test restores on B to give their disk space back.",
        });
    });

    it("says how much it needs and what each Server has when it fits nowhere", () => {
        expect(chooseTestServer([server("a", 5), server("b", 4, 1)], 12 * GIB)).toEqual({
            refusal: expect.stringMatching(/needs 12(\.\d+)? ?G\S* of free Volume space .*A has 5.*B has 4/),
        });
    });
});

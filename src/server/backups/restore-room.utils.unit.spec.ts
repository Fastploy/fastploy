import {
    chainLeastBytes,
    chainRestoreBytes,
    chooseTestServer,
    dumpRestoreBytes,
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

    it("unpacks one full PostgreSQL Backup into its own size and a gigabyte", () => {
        expect(chainRestoreBytes({ chainBytes: [10 * GIB], walBytes: 0 }, 50 * GIB)).toBe(11.5 * GIB);
    });

    it("holds the database and its largest incremental Backup, never the whole chain twice", () => {
        const chain = { chainBytes: [20 * GIB, 4 * GIB, 10 * GIB, 6 * GIB], walBytes: 0 };
        expect(chainRestoreBytes(chain, 100 * GIB)).toBe(53.5 * GIB);
        expect(chainRestoreBytes(chain, 30 * GIB)).toBe(43 * GIB);
        expect(chainLeastBytes(chain)).toBe(30 * GIB);
    });

    it("holds the WAL it replays and as much of what that changes", () => {
        const chain = { chainBytes: [20 * GIB, 4 * GIB], walBytes: 8 * GIB };
        expect(chainRestoreBytes(chain, 20 * GIB)).toBeCloseTo(36 * 1.05 * GIB + GIB, -7);
        expect(chainLeastBytes(chain)).toBe(28 * GIB);
    });

    it("gives a Volume's files their blocks, and never more than the Volume they came from", () => {
        expect(volumeRestoreBytes({ fileBytes: BigInt(0), fileCount: 0 }, 100 * GIB)).toBe(512 * MIB);
        expect(volumeRestoreBytes({ fileBytes: BigInt(0), fileCount: 131_072 }, 100 * GIB)).toBe(1536 * MIB);
        expect(volumeRestoreBytes({ fileBytes: BigInt(90 * GIB), fileCount: 1 }, 90 * GIB)).toBe(90 * GIB);
        expect(volumeRestoreBytes({ fileBytes: null, fileCount: null }, 90 * GIB)).toBe(90 * GIB);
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

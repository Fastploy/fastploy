import {
    deletionFree,
    imageBytes,
    noRoomWords,
    quarantineWords,
    type StorageReport,
    spareRoom,
    unknownImages,
    volumeFailureDetail,
    volumeRoom,
    volumeWaitWords,
} from "./volume.utils";

describe("volumeFailureDetail", () => {
    it("puts a plain sentence first and keeps the Server's own words below it", () => {
        expect(volumeFailureDetail("make", "losetup: exit status 1")).toBe(
            "Its Server couldn't make this Volume. Deploy the App to try again.\nlosetup: exit status 1",
        );
        expect(volumeFailureDetail("grow", "a Volume of 3 GB does not fit: 1 GB is free")).toBe(
            "Its Server has no room to grow this Volume. Move a Volume to another Server, delete Volumes there, or choose a smaller size, then deploy again.\na Volume of 3 GB does not fit: 1 GB is free",
        );
    });
});

describe("volumeWaitWords", () => {
    it("ends the rollout on a refused image, saying why in plain words first", () => {
        const volume = { path: "/data", server: "b", error: volumeFailureDetail("make", "mkfs.xfs exited 1") };
        expect(volumeWaitWords("FAILED", volume)).toEqual({
            detail: "Server b could not make the App's Volume at /data. Deploy again to try once more.\nmkfs.xfs exited 1",
            terminal: true,
        });
        expect(volumeWaitWords("FAILED", { ...volume, error: null })).toEqual({
            detail: "Server b could not make the App's Volume at /data. Deploy again to try once more.",
            terminal: true,
        });
    });
});

const MIB = 1024 * 1024;
const GIB = 1024 * MIB;

function report(
    volumes: { id: string; sizeBytes: number }[] = [],
    orphans: { id: string; sizeBytes: number }[] = [],
    sizeBytes: number | null = 10 * GIB,
): StorageReport {
    return {
        collectedAt: "2026-12-07T12:00:00Z",
        filesystem:
            sizeBytes === null
                ? null
                : {
                      kind: "loop",
                      device: "/dev/loop0",
                      sizeBytes,
                      usedBytes: 0,
                      freeBytes: sizeBytes,
                      reflink: true,
                      directIo: true,
                  },
        error: null,
        volumes: volumes.map((volume) => ({ ...volume, allocatedBytes: 0, snapshots: 0, mounted: true })),
        orphans,
    } as StorageReport;
}

describe("imageBytes", () => {
    it("takes the size in MiB, and never less than the Agent's smallest image of 300 MiB", () => {
        expect(imageBytes(1024)).toBe(GIB);
        expect(imageBytes(100)).toBe(300 * MIB);
    });
});

describe("volumeRoom", () => {
    it("is unknown before the Server reports a volume filesystem", () => {
        expect(volumeRoom(null, [])).toBeNull();
        expect(volumeRoom(report([], [], null), [])).toBeNull();
    });

    it("counts every image Fastploy holds, every one it does not know, and every quarantined one", () => {
        const held = [{ handle: "a", bytes: 2 * GIB }];
        const listed = report(
            [
                { id: "a", sizeBytes: 1 * GIB },
                { id: "stray", sizeBytes: 1 * GIB },
            ],
            [{ id: "old", sizeBytes: 3 * GIB }],
        );
        expect(volumeRoom(listed, held)).toBe(4 * GIB);
    });

    it("counts the unfinished images the Agent cannot remove yet", () => {
        expect(volumeRoom({ ...report(), leftoverBytes: 3 * GIB }, [])).toBe(7 * GIB);
    });
});

describe("spareRoom", () => {
    const nothing = { leaving: new Set<string>(), filling: [] };

    it("is unknown before the Server reports a volume filesystem", () => {
        expect(spareRoom(null, { reserve: 0.2, ...nothing })).toBeNull();
        expect(spareRoom(report([], [], null), { reserve: 0.2, ...nothing })).toBeNull();
    });

    it("keeps the reserve free, however little that leaves", () => {
        expect(spareRoom(report(), { reserve: 0.2, ...nothing })).toBe(8 * GIB);
        const full = report();
        if (full.filesystem) full.filesystem.freeBytes = GIB;
        expect(spareRoom(full, { reserve: 0.2, ...nothing })).toBe(0);
    });

    it("gives back what is being deleted, and leaves the images being filled the rest of their size", () => {
        const listed = report([
            { id: "leaving", sizeBytes: 4 * GIB },
            { id: "filling", sizeBytes: 4 * GIB },
        ]);
        for (const volume of listed.volumes) volume.allocatedBytes = GIB;
        const filling = [{ handle: "filling", bytes: 4 * GIB }];
        expect(spareRoom(listed, { reserve: 0, leaving: new Set(["leaving"]), filling })).toBe(8 * GIB);
    });
});

describe("deletionFree", () => {
    const refused = new Date("2026-12-07T12:00:00Z");
    const mounted = report([{ id: "a", sizeBytes: GIB }]);
    const unmounted = { ...mounted, volumes: mounted.volumes.map((image) => ({ ...image, mounted: false })) };

    it("holds an image its Server's last report lists mounted, and frees one it lists unmounted or not at all", () => {
        expect(deletionFree({ handle: "a", inUseAt: null }, mounted, null)).toBe(false);
        expect(deletionFree({ handle: "a", inUseAt: null }, unmounted, null)).toBe(true);
        expect(deletionFree({ handle: "b", inUseAt: null }, mounted, null)).toBe(true);
        expect(deletionFree({ handle: "a", inUseAt: null }, null, null)).toBe(true);
    });

    it("holds one the Agent refused as in use until a report recorded since lists it unmounted", () => {
        const deletion = { handle: "a", inUseAt: refused };
        expect(deletionFree(deletion, unmounted, null)).toBe(false);
        expect(deletionFree(deletion, unmounted, new Date(refused.getTime() - 1))).toBe(false);
        expect(deletionFree(deletion, mounted, new Date(refused.getTime() + 1))).toBe(false);
        expect(deletionFree(deletion, unmounted, refused)).toBe(true);
        expect(deletionFree(deletion, unmounted, new Date(refused.getTime() + 1))).toBe(true);
    });
});

describe("unknownImages", () => {
    it("names the listed images no Volume or deletion knows", () => {
        const listed = report([
            { id: "a", sizeBytes: GIB },
            { id: "b", sizeBytes: GIB },
        ]);
        expect(unknownImages(listed, new Set(["a"]))).toEqual(["b"]);
    });
});

describe("words", () => {
    it("says why a Volume does not fit, then the fix", () => {
        expect(noRoomWords("srv-1", GIB, 2 * GIB)).toBe(
            "srv-1 has room for 1 GB more of Volumes, and this needs 2 GB. Choose a smaller size, move a Volume to another Server, or delete Volumes there.",
        );
        expect(noRoomWords("srv-1", -GIB, GIB)).toContain("room for 0");
    });

    it("names at most five quarantined images and their total", () => {
        const orphans = Array.from({ length: 7 }, (_, index) => ({ id: `img-${index}`, sizeBytes: GIB }));
        expect(quarantineWords(report([], orphans))).toContain(
            "This Server keeps 7 Volume images Fastploy does not know (img-0, img-1, img-2, img-3, img-4 and 2 more), 7 GB in all.",
        );
        expect(quarantineWords(report([], orphans.slice(0, 1)))).toContain(
            "keeps a Volume image Fastploy does not know (img-0), 1 GB",
        );
    });
});

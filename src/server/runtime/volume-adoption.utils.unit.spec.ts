import type { StorageReport } from "./volume.utils";
import { newestMoved } from "./volume-adoption.utils";

const image = (id: string, moved?: { appVolume: string; at: string }) => ({ id, sizeBytes: 1024, moved });
const on = (serverId: string, ...volumes: ReturnType<typeof image>[]) => ({
    serverId,
    report: { volumes } as unknown as StorageReport,
});
const at = (hour: number) => `2026-12-01T${String(hour).padStart(2, "0")}:00:00Z`;

describe("the newest image a move made of each Volume", () => {
    it("is the last one, wherever the Volume went in between", () => {
        const reports = [
            on("a", image("made-here"), image("third", { appVolume: "data", at: at(9) })),
            on("b", image("second", { appVolume: "data", at: at(8) }), image("log", { appVolume: "logs", at: at(7) })),
        ];
        expect(newestMoved(reports, new Set())).toEqual(
            new Map([
                ["data", { serverId: "a", handle: "third", sizeBytes: 1024, at: at(9) }],
                ["logs", { serverId: "b", handle: "log", sizeBytes: 1024, at: at(7) }],
            ]),
        );
    });

    it("leaves out one Fastploy gave up", () => {
        const reports = [
            on("a", image("cancelled", { appVolume: "data", at: at(9) })),
            on("b", image("second", { appVolume: "data", at: at(8) })),
        ];
        expect(newestMoved(reports, new Set(["cancelled"])).get("data")?.handle).toBe("second");
        expect(newestMoved(reports, new Set(["cancelled", "second"])).size).toBe(0);
    });
});

import { restoredData } from "./restored-data.utils";

describe("restoredData", () => {
    const recoveredAt = "2026-12-07T13:05:00.000Z";

    it("reaches as far as the restore is complete, and names the last write of an idle database", () => {
        const completeUntil = "2026-12-07T14:04:20.000Z";
        expect(restoredData({ recoveredAt, completeUntil })).toEqual({ until: completeUntil, lastWrite: recoveredAt });
    });

    it("names no last write of a database that was writing, or whose last one is not known", () => {
        const completeUntil = "2026-12-07T13:05:40.000Z";
        expect(restoredData({ recoveredAt, completeUntil })).toEqual({ until: completeUntil });
        expect(restoredData({ recoveredAt: null, completeUntil })).toEqual({ until: completeUntil });
        expect(restoredData({ recoveredAt })).toEqual({ until: recoveredAt });
        expect(restoredData({})).toEqual({});
    });
});

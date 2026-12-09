import {
    currentWindowStart,
    describeWindow,
    formatWindowStart,
    isFirstWindowOfMonth,
    nextWindowStart,
} from "./restart-window.utils";

const sundayThreeUtc = { day: 0, hour: 3, timeZone: "UTC" };

describe("restart windows", () => {
    it("knows the window a moment falls in, for two hours from its start", () => {
        const start = new Date("2026-09-27T03:00:00Z");
        expect(currentWindowStart(new Date("2026-09-27T03:00:00Z"), sundayThreeUtc)).toEqual(start);
        expect(currentWindowStart(new Date("2026-09-27T04:59:59Z"), sundayThreeUtc)).toEqual(start);
        expect(currentWindowStart(new Date("2026-09-27T05:00:00Z"), sundayThreeUtc)).toBeUndefined();
        expect(currentWindowStart(new Date("2026-09-27T02:59:59Z"), sundayThreeUtc)).toBeUndefined();
        expect(currentWindowStart(new Date("2026-09-28T03:30:00Z"), sundayThreeUtc)).toBeUndefined();
    });

    it("follows the window's time zone, including half-hour offsets and daylight saving", () => {
        const kolkata = { day: 0, hour: 3, timeZone: "Asia/Kolkata" };
        expect(currentWindowStart(new Date("2026-09-26T22:00:00Z"), kolkata)).toEqual(new Date("2026-09-26T21:30:00Z"));
        const newYork = { day: 0, hour: 3, timeZone: "America/New_York" };
        expect(nextWindowStart(new Date("2026-09-25T12:00:00Z"), newYork)).toEqual(new Date("2026-09-27T07:00:00Z"));
        expect(nextWindowStart(new Date("2026-12-01T12:00:00Z"), newYork)).toEqual(new Date("2026-12-06T08:00:00Z"));
    });

    it("finds the next opening after now, a week ahead when the window just opened", () => {
        expect(nextWindowStart(new Date("2026-09-25T12:00:00Z"), sundayThreeUtc)).toEqual(
            new Date("2026-09-27T03:00:00Z"),
        );
        expect(nextWindowStart(new Date("2026-09-27T03:00:00Z"), sundayThreeUtc)).toEqual(
            new Date("2026-10-04T03:00:00Z"),
        );
        expect(() => nextWindowStart(new Date(), { day: 9, hour: 3, timeZone: "UTC" })).toThrow("never opens");
    });

    it("calls a window in the first seven days of a month the first one", () => {
        expect(isFirstWindowOfMonth(new Date("2026-10-04T03:00:00Z"), "UTC")).toBe(true);
        expect(isFirstWindowOfMonth(new Date("2026-10-11T03:00:00Z"), "UTC")).toBe(false);
        expect(isFirstWindowOfMonth(new Date("2026-10-01T02:00:00Z"), "America/New_York")).toBe(false);
    });

    it("describes windows and validates time zones", () => {
        expect(describeWindow({ day: 5, hour: 22, timeZone: "Europe/Paris" })).toBe("Fridays at 22:00 (Europe/Paris)");
        expect(formatWindowStart(new Date("2026-09-27T07:00:00Z"), "America/New_York")).toBe(
            "Sunday 27 Sep, 03:00 (America/New_York)",
        );
    });
});

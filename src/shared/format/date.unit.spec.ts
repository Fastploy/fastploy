import {
    dateFormat,
    formatAge,
    formatMonthYear,
    formatRelativeTime,
    formatTimeSince,
    isTimeZone,
    wallClock,
    wallClockInstants,
    zoneOffsetMs,
} from "@/shared/format/date";
import { environmentLabel } from "@/shared/format/environment";

const { formatDate, formatDateTime, formatTime } = dateFormat("UTC");

describe("date formatting", () => {
    afterEach(() => {
        vi.useRealTimers();
    });

    it("formats dates in labelled UTC with a three-letter month", () => {
        const date = new Date("2023-09-10T22:05:09Z");
        expect(formatDate(date)).toBe("10 Sep 2023");
        expect(formatDateTime(date)).toBe("10 Sep 2023, 22:05 UTC");
        expect(formatDateTime(date, true)).toBe("10 Sep 2023, 22:05:09 UTC");
        expect(formatTime(date)).toBe("22:05 UTC");
    });

    it("formats dates in the zone asked for, named by its short label", () => {
        const date = new Date("2023-09-10T22:05:09Z");
        const paris = dateFormat("Europe/Paris");
        expect(paris.formatDate(date)).toBe("11 Sep 2023");
        expect(paris.formatDateTime(date, true)).toBe("11 Sep 2023, 00:05:09 GMT+2");
        expect(paris.formatTime(date)).toBe("00:05 GMT+2");
        expect(dateFormat("America/New_York").formatTime(date)).toBe("18:05 EDT");
        expect(dateFormat("Asia/Kolkata").formatTime(date)).toBe("03:35 GMT+5:30");
    });

    it("formats dates that arrive as strings from a cache, and skips invalid ones", () => {
        expect(formatDateTime("2023-09-10T22:05:09.000Z")).toBe("10 Sep 2023, 22:05 UTC");
        expect(formatDateTime("not a date")).toBe("");
    });

    it("returns an empty string without a date", () => {
        expect(formatDate(undefined)).toBe("");
        expect(formatDateTime(null)).toBe("");
        expect(formatTime(null)).toBe("");
    });

    it("formats relative times from the largest whole unit", () => {
        vi.useFakeTimers();
        vi.setSystemTime(new Date("2026-09-16T12:00:00Z"));
        expect(formatRelativeTime(new Date("2026-09-16T11:59:30Z"))).toBe("just now");
        expect(formatRelativeTime("2026-09-16T11:55:00Z")).toBe("5 minutes ago");
        expect(formatRelativeTime("")).toBe("");
        expect(formatRelativeTime("2026-09-16T10:01:00Z")).toBe("1 hour ago");
        expect(formatRelativeTime("2026-09-13T12:00:00Z")).toBe("3 days ago");
        expect(formatRelativeTime("2026-09-18T12:00:00Z")).toBe("in 2 days");
        expect(formatTimeSince("2026-09-16T11:48:00Z")).toBe("12 minutes");
        expect(formatTimeSince("2026-09-16T08:00:00Z", "2026-09-16T11:00:00Z")).toBe("3 hours");
    });

    it("shortens an age to its largest whole unit for dense lists", () => {
        vi.useFakeTimers();
        vi.setSystemTime(new Date("2026-09-16T12:00:00Z"));
        expect(formatAge("2026-09-16T11:59:30Z")).toBe("now");
        expect(formatAge("2026-09-16T11:48:00Z")).toBe("12m");
        expect(formatAge("2026-09-16T09:30:00Z")).toBe("2h");
        expect(formatAge("2026-09-13T12:00:00Z")).toBe("3d");
        expect(formatAge("2026-08-26T12:00:00Z")).toBe("3w");
        expect(formatAge("2026-05-16T12:00:00Z")).toBe("4mo");
        expect(formatAge("2024-09-16T12:00:00Z")).toBe("2y");
        // A clock a little ahead of the server's reads as now, not as a negative age.
        expect(formatAge("2026-09-16T12:00:05Z")).toBe("now");
        expect(formatAge("not a date")).toBe("");
    });

    it("capitalises a plain lowercase Environment name and leaves slugs and the customer's capitals", () => {
        expect(
            ["staging", "production", "Production", "PR #12", "eu-west", "pr-482", "qa2"].map(environmentLabel),
        ).toEqual(["Staging", "Production", "Production", "PR #12", "eu-west", "pr-482", "qa2"]);
    });
});

describe("dates in fixed zones and across daylight saving time", () => {
    const berlin = dateFormat("Europe/Berlin");
    const losAngeles = dateFormat("America/Los_Angeles");

    it("formats one moment in UTC, Berlin and Los Angeles", () => {
        const moment = new Date("2026-11-24T10:00:00Z");
        expect(dateFormat("UTC").formatDateTime(moment)).toBe("24 Nov 2026, 10:00 UTC");
        expect(berlin.formatDateTime(moment)).toBe("24 Nov 2026, 11:00 GMT+1");
        expect(losAngeles.formatDateTime(moment)).toBe("24 Nov 2026, 02:00 PST");
    });

    it("crosses Berlin's spring and autumn changes, both at 01:00 UTC", () => {
        expect(berlin.formatDateTime("2026-03-29T00:59:00Z")).toBe("29 Mar 2026, 01:59 GMT+1");
        expect(berlin.formatDateTime("2026-03-29T01:00:00Z")).toBe("29 Mar 2026, 03:00 GMT+2");
        expect(berlin.formatDateTime("2026-10-25T00:59:00Z")).toBe("25 Oct 2026, 02:59 GMT+2");
        expect(berlin.formatDateTime("2026-10-25T01:00:00Z")).toBe("25 Oct 2026, 02:00 GMT+1");
    });

    it("crosses Los Angeles' changes, where the date differs from UTC's", () => {
        expect(losAngeles.formatDateTime("2026-03-08T09:59:00Z")).toBe("8 Mar 2026, 01:59 PST");
        expect(losAngeles.formatDateTime("2026-03-08T10:00:00Z")).toBe("8 Mar 2026, 03:00 PDT");
        expect(losAngeles.formatDate("2026-11-01T06:30:00Z")).toBe("31 Oct 2026");
    });

    it("knows how far a zone's clock runs ahead of UTC, daylight saving included", () => {
        expect(zoneOffsetMs(Date.parse("2026-07-01T12:00:00Z"), "Europe/Paris")).toBe(2 * 3_600_000);
        expect(zoneOffsetMs(Date.parse("2026-12-01T12:00:00Z"), "Europe/Paris")).toBe(3_600_000);
        expect(zoneOffsetMs(Date.parse("2026-12-01T12:00:00.750Z"), "Asia/Kolkata")).toBe(5.5 * 3_600_000);
        expect(zoneOffsetMs(Date.parse("2026-12-01T12:00:00Z"), "UTC")).toBe(0);
        expect(zoneOffsetMs(Date.parse("2026-07-01T12:00:00Z"), "America/Los_Angeles")).toBe(-7 * 3_600_000);
    });

    it("reads a moment's wall clock in a zone as numbers", () => {
        expect(wallClock(Date.parse("2026-11-01T06:30:00Z"), "America/Los_Angeles")).toEqual({
            year: 2026,
            month: 10,
            day: 31,
            weekday: 6,
            hour: 23,
            minute: 30,
            second: 0,
            timeZoneName: "PDT",
        });
        expect(() => wallClock(Number.NaN, "UTC")).toThrow();
    });

    it.each([
        ["2026-07-01T12:00", "Europe/Berlin", ["2026-07-01T10:00:00.000Z"]],
        ["2026-12-01T12:00:07", "Europe/Berlin", ["2026-12-01T11:00:07.000Z"]],
        ["2026-12-01T12:00:07", "UTC", ["2026-12-01T12:00:07.000Z"]],
        ["2026-12-01T00:15", "Asia/Kolkata", ["2026-11-30T18:45:00.000Z"]],
        ["2026-03-29T01:59:59", "Europe/Berlin", ["2026-03-29T00:59:59.000Z"]],
        ["2026-03-29T02:30", "Europe/Berlin", []],
        ["2026-03-29T03:00", "Europe/Berlin", ["2026-03-29T01:00:00.000Z"]],
        ["2026-10-25T01:59:59", "Europe/Berlin", ["2026-10-24T23:59:59.000Z"]],
        ["2026-10-25T02:30", "Europe/Berlin", ["2026-10-25T00:30:00.000Z", "2026-10-25T01:30:00.000Z"]],
        ["2026-10-25T03:00", "Europe/Berlin", ["2026-10-25T02:00:00.000Z"]],
        ["2026-03-08T02:30", "America/Los_Angeles", []],
        ["2026-11-01T01:30", "America/Los_Angeles", ["2026-11-01T08:30:00.000Z", "2026-11-01T09:30:00.000Z"]],
        ["", "UTC", []],
    ])("finds the moments the clock reads %s in %s", (wall, zone, moments) => {
        expect(wallClockInstants(wall, zone).map((at) => at.toISOString())).toEqual(moments);
    });

    it("finds the moment of a year still being typed", () => {
        expect(wallClockInstants("0002-02-01T12:00", "UTC").map((at) => at.toISOString())).toEqual([
            "0002-02-01T12:00:00.000Z",
        ]);
    });

    it("tells a known time zone from an unknown one", () => {
        expect(isTimeZone("Europe/Berlin")).toBe(true);
        expect(isTimeZone("Mars/Olympus")).toBe(false);
    });

    it("names the month a date falls in, in UTC", () => {
        expect(formatMonthYear(new Date("2031-04-30T00:00:00Z"))).toBe("April 2031");
        expect(formatMonthYear(new Date("2026-08-31T23:30:00-02:00"))).toBe("September 2026");
    });
});

import { formatChartTime, formatTooltipTime } from "@/shared/format/date";
import {
    formatByteRate,
    formatBytes,
    formatBytesOf,
    formatCores,
    formatCoresOf,
    formatCount,
    formatMegabytes,
    formatMillicores,
    formatNumber,
    formatPercent,
    formatPerSecond,
    formatRequestRate,
    formatResponseTime,
} from "@/shared/format/number";

const AT = Date.parse("2026-10-23T07:05:00Z");

it("labels the time axis by the time of day, or by the date beyond a day, in the zone times show in", () => {
    expect(formatChartTime(AT, 3_600_000, "UTC")).toBe("07:05");
    expect(formatChartTime(AT, 3_600_000, "Asia/Kolkata")).toBe("12:35");
    expect(formatChartTime(AT, 7 * 86_400_000, "UTC")).toBe("23 Oct");
    expect(formatChartTime(Date.parse("2026-10-23T23:30:00Z"), 7 * 86_400_000, "Europe/Paris")).toBe("24 Oct");
    expect(formatChartTime(Number.NaN, 3_600_000, "UTC")).toBe("");
    expect(formatTooltipTime(AT, "UTC")).toBe("23 Oct 2026, 07:05 UTC");
    expect(formatTooltipTime(AT, "Europe/Paris")).toBe("23 Oct 2026, 09:05 GMT+2");
});

it("formats usage the way people read it", () => {
    expect(formatByteRate(2048)).toBe("2 KB/s");
    expect([0, 1e-7, 0.00431, 0.015, 0.123, 1, 1.25, 8].map(formatCores)).toEqual([
        "0 CPU",
        "0 CPU",
        "0.0043 CPU",
        "0.015 CPU",
        "0.12 CPU",
        "1 CPU",
        "1.25 CPU",
        "8 CPU",
    ]);
    expect([formatCoresOf(0.4321, 8), formatCoresOf(2, 1)]).toEqual(["0.43 of 8 CPU", "2 of 1 CPU"]);
    expect([250, 500, 1000, 4000].map(formatMillicores)).toEqual(["0.25 CPU", "0.5 CPU", "1 CPU", "4 CPU"]);
    expect([0, 0.04, 0.06, 3.24, 9.96, 42.4, 100].map(formatPercent)).toEqual([
        "0%",
        "<0.1%",
        "0.1%",
        "3.2%",
        "10%",
        "42%",
        "100%",
    ]);
    expect([0, 0.05, 25].map(formatRequestRate)).toEqual(["0/min", "3/min", "1.5K/min"]);
    expect([0, 0.42, 4.24, 42.3, 1234].map(formatPerSecond)).toEqual(["0/s", "0.42/s", "4.2/s", "42/s", "1.2K/s"]);
    expect([0.123, 0.5, 2].map(formatCores)).toEqual(["0.12 CPU", "0.5 CPU", "2 CPU"]);
    expect([0.008, 0.24, 1.26].map(formatResponseTime)).toEqual(["8 ms", "240 ms", "1.3 s"]);
    expect(formatCount(12_900)).toBe("12.9K");
});

it("groups numbers by thousands, whatever the reader's locale", () => {
    expect([0, 999, 1_000, 1_234_567, 1234.5].map(formatNumber)).toEqual(["0", "999", "1,000", "1,234,567", "1,234.5"]);
});

it("names a size's unit once when what is used and what there is share it", () => {
    expect(formatBytesOf(46.5 * 1024 ** 3, 96 * 1024 ** 3)).toBe("46.5 of 96 GB");
    expect(formatBytesOf(595 * 1024 ** 3, 1.14 * 1024 ** 4)).toBe("595 GB of 1.14 TB");
    expect(formatBytesOf(0, 2 * 1024 ** 3)).toBe("0 B of 2 GB");
});

describe("formatBytes", () => {
    it("shows a size in the largest unit of 1024 with at most three significant digits", () => {
        expect(
            [512, 1024, 1536, 1500, 1_500_000, 15 * 1024 ** 2 + 300_000, 146.4 * 1024 ** 2].map(formatBytes),
        ).toEqual(["512 B", "1 KB", "1.5 KB", "1.46 KB", "1.43 MB", "15.3 MB", "146 MB"]);
    });

    it("drops trailing zeros at an exact unit", () => {
        expect([1024 ** 2, 1024 ** 3, 10 * 1024 ** 3, 1024 ** 4].map(formatBytes)).toEqual([
            "1 MB",
            "1 GB",
            "10 GB",
            "1 TB",
        ]);
    });

    it("shows under a gigabyte in MB, and moves to the next unit when rounding reaches it", () => {
        expect(formatBytes(0.5 * 1024 ** 3)).toBe("512 MB");
        expect(formatBytes(1023 * 1024 ** 2)).toBe("1023 MB");
        expect(formatBytes(1023.7 * 1024 ** 2)).toBe("1 GB");
        expect(formatBytes(1023.6)).toBe("1 KB");
    });

    it("stops at TB", () => {
        expect(formatBytes(2.5 * 1024 ** 4)).toBe("2.5 TB");
        expect(formatBytes(10_000 * 1024 ** 4)).toBe("10000 TB");
    });

    it("shows nothing and less than a byte as 0 B, and a shrink with its sign", () => {
        expect([0, 0.4, Number.NaN].map((bytes) => formatBytes(bytes))).toEqual(["0 B", "0 B", "0 B"]);
        expect(formatBytes(-1536)).toBe("-1.5 KB");
    });

    it("leaves an unknown size to the caller", () => {
        expect(formatBytes(null)).toBeUndefined();
        expect(formatBytes(undefined)).toBeUndefined();
    });
});

describe("formatMegabytes", () => {
    it("shows a Volume size or memory stored in MB in the unit people read it in", () => {
        expect([200, 256, 512, 1024, 1536, 2048, 10_240, 20_480, 1_048_576].map(formatMegabytes)).toEqual([
            "200 MB",
            "256 MB",
            "512 MB",
            "1 GB",
            "1.5 GB",
            "2 GB",
            "10 GB",
            "20 GB",
            "1 TB",
        ]);
    });

    it("rounds an odd size to three significant digits", () => {
        expect([1100, 4500, 0].map(formatMegabytes)).toEqual(["1.07 GB", "4.39 GB", "0 B"]);
    });

    it("leaves an unknown size to the caller", () => {
        expect(formatMegabytes(null)).toBeUndefined();
        expect(formatMegabytes(undefined)).toBeUndefined();
    });
});

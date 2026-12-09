import { formatChartTime, formatTooltipTime } from "@/shared/format/date";
import {
    formatBytes,
    formatCount,
    formatMetricBytes,
    formatMetricCores,
    formatMetricPercent,
    formatMetricRate,
    formatNumber,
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
    expect([0, 0.4, 512, 1536, 5 * 1024 ** 4 * 2000].map(formatMetricBytes)).toEqual([
        "0 B",
        "0 B",
        "512 B",
        "1.5 KB",
        "10000 TB",
    ]);
    expect(formatMetricRate(2048)).toBe("2 KB/s");
    expect([0, 1e-7, 0.00431, 0.015, 0.123, 1, 1.25].map(formatMetricCores)).toEqual([
        "0 cores",
        "0 cores",
        "0.0043 cores",
        "0.015 cores",
        "0.12 cores",
        "1 core",
        "1.25 cores",
    ]);
    expect([3.24, 42.4].map(formatMetricPercent)).toEqual(["3.2%", "42%"]);
    expect([0, 0.05, 25].map(formatRequestRate)).toEqual(["0/min", "3/min", "1.5K/min"]);
    expect([0.008, 0.24, 1.26].map(formatResponseTime)).toEqual(["8 ms", "240 ms", "1.3 s"]);
    expect(formatCount(12_900)).toBe("12.9K");
});

it("groups numbers by thousands, whatever the reader's locale", () => {
    expect([0, 999, 1_000, 1_234_567, 1234.5].map(formatNumber)).toEqual(["0", "999", "1,000", "1,234,567", "1,234.5"]);
});

it("gives a size to two decimals up to GB", () => {
    expect([0, 512, 1536, 1_500_000, 5 * 1024 ** 3].map(formatBytes)).toEqual([
        "0 B",
        "512 B",
        "1.5 KB",
        "1.43 MB",
        "5 GB",
    ]);
});

const grouped = new Intl.NumberFormat("en-US");
const compact = new Intl.NumberFormat("en-US", { maximumSignificantDigits: 3, notation: "compact" });
const UNITS = ["B", "KB", "MB", "GB", "TB"];

/** Whatever the reader's locale: 1,234,567.5. */
export function formatNumber(value: number) {
    return grouped.format(value);
}

/** A size to two decimals in the largest unit up to GB: 0 B, 512 B, 1.46 MB. */
export function formatBytes(bytes: number) {
    if (bytes === 0) return "0 B";
    const k = 1024;
    const sizes = ["B", "KB", "MB", "GB"];
    const i = Math.floor(Math.log(bytes) / Math.log(k));
    return `${Math.round((bytes / k ** i) * 100) / 100} ${sizes[i]}`;
}

/** Bytes in the largest whole unit, with one decimal: 0 B, 512 B, 1.4 MB. */
export function formatMetricBytes(bytes: number) {
    if (bytes < 1) return "0 B";
    const unit = Math.min(UNITS.length - 1, Math.floor(Math.log(bytes) / Math.log(1024)));
    return `${Number((bytes / 1024 ** unit).toFixed(1))} ${UNITS[unit]}`;
}

export function formatMetricRate(bytesPerSecond: number) {
    return `${formatMetricBytes(bytesPerSecond)}/s`;
}

/** CPU at a precision people read, which also tells axis steps apart: 0.0043 cores, 0.015 cores, 1.25 cores. */
export function formatMetricCores(cores: number) {
    // Under a millionth of a core reads as none, rather than in exponent notation.
    const value = cores < 1e-6 ? 0 : Number(cores < 1 ? cores.toPrecision(2) : cores.toFixed(2));
    return `${value} ${value === 1 ? "core" : "cores"}`;
}

export function formatMetricPercent(percent: number) {
    return `${Number(percent.toFixed(percent < 10 ? 1 : 0))}%`;
}

/** Requests per minute, the unit that stays readable for quiet and busy Apps alike: 3/min, 1.2K/min. */
export function formatRequestRate(perSecond: number) {
    return `${compact.format(perSecond * 60)}/min`;
}

export function formatResponseTime(seconds: number) {
    return seconds < 1 ? `${Math.round(seconds * 1000)} ms` : `${Number(seconds.toFixed(1))} s`;
}

export function formatCount(value: number) {
    return compact.format(value);
}

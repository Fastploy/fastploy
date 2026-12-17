const grouped = new Intl.NumberFormat("en-US");
const compact = new Intl.NumberFormat("en-US", { maximumSignificantDigits: 3, notation: "compact" });
const compactRate = new Intl.NumberFormat("en-US", { maximumSignificantDigits: 2, notation: "compact" });
const BYTE_UNITS = ["B", "KB", "MB", "GB", "TB"];

/** Volume sizes and memory are stored in MB of 1024 × 1024 bytes. */
export const BYTES_PER_MEGABYTE = 1024 ** 2;

/** Whatever the reader's locale: 1,234,567.5. */
export function formatNumber(value: number) {
    return grouped.format(value);
}

/** At most three significant digits, without trailing zeros: 1.46, 14.6, 146, 1023. */
function significant(value: number) {
    return Number(value.toFixed(value < 10 ? 2 : value < 100 ? 1 : 0));
}

/**
 * A size in the largest unit of 1024 up to TB: 0 B, 512 B, 1.5 KB, 1.46 MB, 10 GB, 2.5 TB. Nothing for an unknown
 * size, so a caller says how it shows one.
 */
export function formatBytes(bytes: number): string;
export function formatBytes(bytes: number | null | undefined): string | undefined;
export function formatBytes(bytes: number | null | undefined) {
    if (bytes == null) return undefined;
    if (bytes < 0) return `-${formatBytes(-bytes)}`;
    if (!(bytes >= 1)) return "0 B";
    let unit = Math.min(BYTE_UNITS.length - 1, Math.floor(Math.log(bytes) / Math.log(1024)));
    // 1023.7 MB rounds to 1024 MB, which reads as the next unit.
    if (unit < BYTE_UNITS.length - 1 && significant(bytes / 1024 ** unit) >= 1024) unit += 1;
    const value = bytes / 1024 ** unit;
    return `${unit === 0 ? Math.round(value) : significant(value)} ${BYTE_UNITS[unit]}`;
}

/** A Volume size or memory as stored, in MB: 200 MB, 1.5 GB, 10 GB. */
export function formatMegabytes(megabytes: number): string;
export function formatMegabytes(megabytes: number | null | undefined): string | undefined;
export function formatMegabytes(megabytes: number | null | undefined) {
    return megabytes == null ? undefined : formatBytes(megabytes * BYTES_PER_MEGABYTE);
}

/** A size in use beside what there is, naming a shared unit once: 47 of 96 GB, but 595 GB of 1.14 TB. */
export function formatBytesOf(used: number, capacity: number) {
    const [amount, unit] = formatBytes(used).split(" ");
    const whole = formatBytes(capacity);
    return whole.endsWith(` ${unit}`) ? `${amount} of ${whole}` : `${formatBytes(used)} of ${whole}`;
}

export function formatByteRate(bytesPerSecond: number) {
    return `${formatBytes(bytesPerSecond)}/s`;
}

/** Cores at a precision people read, which also tells axis steps apart: 0.0043, 0.015, 1.25. */
function coreCount(cores: number) {
    // Under a millionth of a core reads as none, rather than in exponent notation.
    return cores < 1e-6 ? 0 : Number(cores < 1 ? cores.toPrecision(2) : cores.toFixed(2));
}

/** CPU in cores, as the design writes it everywhere: 0.0043 CPU, 0.5 CPU, 1 CPU, 8 CPU. */
export function formatCores(cores: number) {
    return `${coreCount(cores)} CPU`;
}

/** CPU in use beside what there is, as sizes read: 0.43 of 8 CPU. */
export function formatCoresOf(used: number, capacity: number) {
    return `${coreCount(used)} of ${formatCores(capacity)}`;
}

/** CPU as stored, in thousandths of a core: 250 is 0.25 CPU. */
export function formatMillicores(millicores: number) {
    return formatCores(millicores / 1000);
}

/** A share of 0 to 100: 3.2%, 42%, and <0.1% for a share too small to round to one. */
export function formatPercent(percent: number) {
    if (percent > 0 && percent < 0.05) return "<0.1%";
    return `${Number(percent.toFixed(percent < 10 ? 1 : 0))}%`;
}

/** Requests per minute, the unit that stays readable for quiet and busy Apps alike: 3/min, 1.2K/min. */
export function formatRequestRate(perSecond: number) {
    return `${compact.format(perSecond * 60)}/min`;
}

/** Requests a second, as the App panel's Usage reads them: 42/s, 4.2/s, 0.42/s, 1.2K/s. */
export function formatPerSecond(perSecond: number) {
    return `${compactRate.format(perSecond)}/s`;
}

export function formatResponseTime(seconds: number) {
    return seconds < 1 ? `${Math.round(seconds * 1000)} ms` : `${Number(seconds.toFixed(1))} s`;
}

export function formatCount(value: number) {
    return compact.format(value);
}

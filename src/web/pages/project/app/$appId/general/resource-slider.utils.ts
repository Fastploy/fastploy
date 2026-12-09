/** CPU stops in millicores: 0.25 to 8 cores. */
export const CPU_MARKS = [250, 500, 1_000, 2_000, 4_000, 8_000];
/** Memory stops in MB: 256 MB to 16 GB. */
export const MEMORY_MARKS = [256, 512, 1_024, 2_048, 4_096, 8_192, 16_384];

/**
 * The stops of a resource slider: None first, then the standard marks and any value off them, such as the
 * saved one or a suggestion, so an existing value is never rounded away.
 */
export function sliderMarks(base: number[], ...values: unknown[]): (number | null)[] {
    const extra = values.filter((value): value is number => typeof value === "number" && value > 0);
    return [null, ...[...new Set([...base, ...extra])].sort((a, b) => a - b)];
}

/** Memory in MB as a short tick label: 256M, 1G, 1.5G. */
export function shortMegabytes(megabytes: number) {
    return megabytes >= 1_024 ? `${Number((megabytes / 1_024).toFixed(2))}G` : `${megabytes}M`;
}

/** Millicores as a short tick label in cores: 0.25, 2. */
export function shortCores(millicores: number) {
    return String(Number((millicores / 1_000).toFixed(3)));
}

export type SizeUnit = "MB" | "GB";
export const MEGABYTES: Record<SizeUnit, number> = { MB: 1, GB: 1_024 };

/** Up to three decimals, without trailing zeros: 0.25, 1.5, 6. */
export function decimal(value: number) {
    return String(Number(value.toFixed(3)));
}

/** A size stored in MB as people read it: 512 MB, 1.5 GB, 6 GB. */
export function formatMegabytes(megabytes: number) {
    return megabytes >= MEGABYTES.GB ? `${decimal(megabytes / MEGABYTES.GB)} GB` : `${decimal(megabytes)} MB`;
}

/** Millicores as cores: 0.25, 2. */
export function formatCores(millicores: number) {
    return decimal(millicores / 1_000);
}

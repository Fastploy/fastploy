export type SizeUnit = "MB" | "GB";
export const MEGABYTES: Record<SizeUnit, number> = { MB: 1, GB: 1_024 };

/** Up to three decimals, without trailing zeros: 0.25, 1.5, 6. */
export function decimal(value: number) {
    return String(Number(value.toFixed(3)));
}

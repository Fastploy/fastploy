export const SPARK_WIDTH = 120;
export const SPARK_HEIGHT = 28;

/**
 * The SVG path of values drawn across the box: from 0 to `max`, or with `fit` around their own lowest and highest,
 * so a disk that grew a little still shows its climb (the design's `fpSpark`). The fit keeps a margin of at least a
 * thousandth of the value, so a disk that gained a few megabytes stays nearly flat instead of filling the box.
 */
export function sparkPath(values: number[], max?: number, fit = false) {
    if (values.length < 2) return "";
    const lowest = Math.min(...values);
    const highest = Math.max(...values);
    const pad = fit ? Math.max((highest - lowest) * 0.2, Math.abs(highest) * 0.001) : 0;
    const low = fit ? lowest - pad : 0;
    const high = fit ? highest + pad : (max ?? highest);
    // A flat line sits in the middle rather than on an edge, where it would read as empty or as full.
    const spread = high - low;
    const y = (value: number) =>
        spread > 0 ? SPARK_HEIGHT - ((value - low) / spread) * SPARK_HEIGHT : SPARK_HEIGHT / 2;
    const x = (index: number) => (index / (values.length - 1)) * SPARK_WIDTH;
    return values
        .map((value, index) => `${index === 0 ? "M" : "L"}${x(index).toFixed(1)},${y(value).toFixed(1)}`)
        .join("");
}

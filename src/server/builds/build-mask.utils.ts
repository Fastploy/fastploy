/** Shorter values are left in build logs, so a value such as `true` or `production` does not hide common words. */
const MIN_MASKED_LENGTH = 8;

/**
 * Each line of each value, longest first, so a value that contains another is replaced whole: logs are written line by
 * line.
 */
export function maskableValues(values: string[]) {
    const lines = values.flatMap((value) => value.split(/\r?\n/)).filter((line) => line.length >= MIN_MASKED_LENGTH);
    return [...new Set(lines)].sort((a, b) => b.length - a.length);
}

export function maskValues(text: string, values: string[]) {
    return values.reduce((masked, value) => masked.replaceAll(value, "***"), text);
}

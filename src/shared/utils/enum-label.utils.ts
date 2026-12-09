/** Display internal enum values without changing their stored or transmitted form. */
export function enumLabel(value: string): string {
    const words = value.replaceAll("_", " ").toLowerCase();
    return words.charAt(0).toUpperCase() + words.slice(1);
}

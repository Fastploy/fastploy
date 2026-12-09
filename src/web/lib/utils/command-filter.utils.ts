/**
 * Ranks a command row for a search: every word of the search must appear in its name or keywords, so "draw" finds
 * draw.io and not WordPress, as cmdk's default letter-by-letter match would. A name that starts with the search
 * ranks first, then one that contains it, then a match in the keywords only.
 */
export function commandFilter(value: string, search: string, keywords: string[] = []) {
    const words = search.toLowerCase().split(/\s+/).filter(Boolean);
    if (words.length === 0) return 1;
    const name = value.toLowerCase();
    const text = [name, ...keywords].join(" ").toLowerCase();
    if (!words.every((word) => text.includes(word))) return 0;
    const phrase = words.join(" ");
    if (name.startsWith(phrase)) return 1;
    return name.includes(phrase) ? 0.8 : 0.5;
}

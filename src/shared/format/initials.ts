/** Up to two initials: an email's name part, split on spaces, dots and dashes. */
export function initialsOf(name: string) {
    const words = name
        .replace(/@.*/, "")
        .split(/[\s.-]+/)
        .filter(Boolean);
    return (
        words
            .slice(0, 2)
            .map((word) => word[0]?.toUpperCase())
            .join("") || "?"
    );
}

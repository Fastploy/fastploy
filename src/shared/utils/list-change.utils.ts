/**
 * A list's change by what it adds and removes, as two full lists would not fit: "adds ADMIN_CLAIM_TOKEN; removes
 * OLD_KEY". Undefined when only the order changed.
 */
export function listChangeText(before: readonly unknown[], after: readonly unknown[]) {
    const [was, is] = [before, after].map((items) => new Set(items.map(String)));
    const added = [...is].filter((item) => !was.has(item));
    const removed = [...was].filter((item) => !is.has(item));
    const parts = [
        ...(added.length ? [`adds ${added.join(", ")}`] : []),
        ...(removed.length ? [`removes ${removed.join(", ")}`] : []),
    ];
    return parts.length ? parts.join("; ") : undefined;
}

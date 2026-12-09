import type { FieldValues, Path, PathValue, UseFormReturn } from "react-hook-form";

const isPlainContainer = (value: unknown): value is Record<string, unknown> =>
    typeof value === "object" &&
    value !== null &&
    (Array.isArray(value) || Object.getPrototypeOf(value) === Object.prototype);

/**
 * A copy of form values that later edits cannot change: react-hook-form's `getValues()` copies only the top level
 * and edits nested values in place. Arrays, plain objects and dates are copied; anything else, such as a File,
 * is kept as is.
 */
export function snapshotValues<T>(value: T): T {
    if (value instanceof Date) return new Date(value) as T;
    if (!isPlainContainer(value)) return value;
    if (Array.isArray(value)) return value.map(snapshotValues) as T;
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, snapshotValues(item)])) as T;
}

/** Whether two form values hold the same data: arrays and plain objects by their contents, dates by time. */
export function isSameValue(a: unknown, b: unknown): boolean {
    if (Object.is(a, b)) return true;
    if (a instanceof Date && b instanceof Date) return a.getTime() === b.getTime();
    if (!isPlainContainer(a) || !isPlainContainer(b) || Array.isArray(a) !== Array.isArray(b)) return false;
    const keys = Object.keys(a);
    return (
        keys.length === Object.keys(b).length &&
        keys.every((key) => Object.hasOwn(b, key) && isSameValue(a[key], b[key]))
    );
}

/**
 * Continues a form from what a save stored: `stored` becomes what the form compares against. A field changed
 * since the form sent `sent` keeps its newer value as an unsaved change, so the person still sees it and the
 * next save sends it.
 */
export function resetAfterSave<TValues extends FieldValues>(
    form: Pick<UseFormReturn<TValues, unknown, unknown>, "getValues" | "reset" | "setValue">,
    sent: TValues,
    stored: TValues,
) {
    const current = form.getValues();
    form.reset(stored);
    for (const name of Object.keys(current) as Path<TValues>[]) {
        const value = current[name] as PathValue<TValues, Path<TValues>>;
        if (!isSameValue(value, sent[name])) form.setValue(name, value, { shouldDirty: true });
    }
}

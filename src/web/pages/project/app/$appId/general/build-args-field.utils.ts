/**
 * Rows as the stored JSON object of names to values. Any row, even an unnamed one, makes the form dirty, so
 * an empty value only ever means "keep what is saved".
 */
export function buildArgsJson(rows: { name: string; value: string }[]) {
    return rows.length ? JSON.stringify(Object.fromEntries(rows.map(({ name, value }) => [name.trim(), value]))) : "";
}

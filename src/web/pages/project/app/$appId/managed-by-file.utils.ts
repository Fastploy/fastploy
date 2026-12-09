/** The form fields a save changes, each named as fastploy.yaml's managed field when `aliases` maps it. */
export function changedFields(dirtyFields: object, aliases: Record<string, string[]> = {}): string[] {
    return Object.keys(dirtyFields).flatMap((name) => aliases[name] ?? [name]);
}

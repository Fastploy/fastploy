import type { FileOverride } from "@/shared/model/file-stack.model";

/** A managed field or file key as fastploy.yaml readers know it: a variable's name, an extension, or the key. */
const fieldLabel = (field: string) => field.replace(/^env\./, "").replace(/^extensions\.(.+)$/, "$1 extension");

/** One key the dashboard overrides, with both values: "replicas: 2 in the dashboard, 1 in fastploy.yaml". */
export function overrideText({ key, dashboard, file }: FileOverride) {
    if (dashboard === undefined || file === undefined) return `${fieldLabel(key)}: differs from fastploy.yaml`;
    return `${fieldLabel(key)}: ${dashboard} in the dashboard, ${file} in fastploy.yaml`;
}

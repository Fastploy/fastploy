import type { RestorePoint } from "@/shared/contracts/app/app-storage";

/** What a restore point is: who saved it and when; why it failed when it did. */
export function restorePointDetail(point: RestorePoint, when: string): string {
    if (point.state === "FAILED") return point.error ?? "The Server couldn't save it.";
    const parts = [point.kind === "PRE_RESTORE" ? "Saved before restore" : "Restore point"];
    if (point.label) parts.push(when);
    return parts.join(" · ");
}

import type { RestorePoint } from "@/shared/contracts/app/app-storage";

const SAVED: Record<RestorePoint["kind"], string> = {
    RESTORE_POINT: "Restore point",
    PRE_RESTORE: "Saved before restore",
    PRE_UPGRADE: "Saved before upgrade, for Undo upgrade",
};

/** What a restore point is: who saved it and when. A failed one says so; the Server's own words are shown apart. */
export function restorePointDetail(point: RestorePoint, when: string): string {
    if (point.state === "FAILED") return "The Server couldn't save it. Save a restore point again.";
    const parts = [SAVED[point.kind]];
    if (point.label) parts.push(when);
    return parts.join(" · ");
}

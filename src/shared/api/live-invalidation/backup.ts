import type { KeyPrefix } from "../keys";
import type { Change } from "./change";

/** A backup or restore run changed status: Backups, and the App, whose page shows its schedules' latest Backup. */
export const backup = (change: Change<"backup">): KeyPrefix[] => [
    ["app", "backups"],
    ...(change.appId ? [["app", "apps", change.appId]] : []),
];

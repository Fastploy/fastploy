import type { KeyPrefix } from "../keys";
import type { Change } from "./change";

/** A job or command run started or ended: the App's jobs and the run itself. */
export const run = (change: Change<"run">): KeyPrefix[] => [
    ["app", "apps", change.appId, "cron-jobs"],
    ["app", "runs", change.id],
];

import type { KeyPrefix } from "../keys";
import type { Change } from "./change";

/** An App's settings, status or routes changed: everything about it, and its Project's canvas. */
export const app = (change: Change<"app">): KeyPrefix[] => [
    ["app", "apps", change.id],
    ...(change.projectId ? [["app", "projects", change.projectId, "canvas"]] : []),
];

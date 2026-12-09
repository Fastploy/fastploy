import type { KeyPrefix } from "../keys";
import type { Change } from "./change";

/** A Stack's lifecycle or Deployment changed: the Stack, and its Project's canvas. */
export const stack = (change: Change<"stack">): KeyPrefix[] => [
    ["app", "stacks", change.id],
    ...(change.projectId ? [["app", "projects", change.projectId, "canvas"]] : []),
];

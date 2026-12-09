import type { KeyPrefix } from "../keys";
import type { Change } from "./change";

/** A Build started or ended: the App's Builds and the Organization's Builds list. */
export const build = (change: Change<"build">): KeyPrefix[] => [
    ["app", "apps", change.appId, "builds"],
    ["app", "builds"],
];

import type { KeyPrefix } from "../keys";
import type { Change } from "./change";

/** A Compute connected, reported, updated or is going away: it, and the Computes list. */
export const compute = (change: Change<"compute">): KeyPrefix[] => [
    ["app", "computes", change.id],
    ["app", "computes"],
];

import type { KeyPrefix } from "../keys";
import type { Change } from "./change";

/** The Overview summarizes the Projects, Apps and Compute a person may read; Monitoring picks among the Computes. */
const OVERVIEW: KeyPrefix = ["app", "overview"];

const BY_KIND: Record<Change<"organization">["kind"], KeyPrefix[]> = {
    projects: [["app", "projects"], ["app", "me"], OVERVIEW],
    apps: [["app", "projects"], OVERVIEW],
    members: [["app", "team"], ["app", "me"], OVERVIEW],
    settings: [["app", "me"]],
    computes: [["app", "computes"], OVERVIEW, ["app", "monitoring"]],
    connections: [
        ["app", "git-connections"],
        ["app", "registry-connections"],
        ["app", "storage-connections"],
        ["app", "integrations"],
    ],
};

/** Named by kind only. */
export const organization = (change: Change<"organization">): KeyPrefix[] => BY_KIND[change.kind];

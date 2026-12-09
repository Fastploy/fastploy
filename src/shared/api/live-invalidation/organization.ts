import type { KeyPrefix } from "../keys";
import type { Change } from "./change";

const BY_KIND: Record<Change<"organization">["kind"], KeyPrefix[]> = {
    projects: [
        ["app", "projects"],
        ["app", "me"],
    ],
    apps: [["app", "projects"]],
    members: [
        ["app", "team"],
        ["app", "me"],
    ],
    settings: [["app", "me"]],
    computes: [["app", "computes"]],
    connections: [
        ["app", "git-connections"],
        ["app", "registry-connections"],
        ["app", "storage-connections"],
        ["app", "integrations"],
    ],
};

/** Named by kind only. */
export const organization = (change: Change<"organization">): KeyPrefix[] => BY_KIND[change.kind];

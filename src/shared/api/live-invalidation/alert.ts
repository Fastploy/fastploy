import type { KeyPrefix } from "../keys";
import type { Change } from "./change";

/** An Alert opened or resolved: the Alerts and the unread badge. */
export const alert = (_change: Change<"alert">): KeyPrefix[] => [["app", "alerts"]];

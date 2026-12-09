import type { KeyPrefix } from "../keys";
import type { Change } from "./change";

/** A Domain's check finished: the Domains list. */
export const domain = (_change: Change<"domain">): KeyPrefix[] => [["app", "domains"]];

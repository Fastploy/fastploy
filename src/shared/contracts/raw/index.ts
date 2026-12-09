import { streamContracts } from "./streams";

/**
 * Streams, downloads, callbacks and webhooks at URLs of their own. One spread per file, alphabetical;
 * `src/api/raw/index.ts` binds each at the same position.
 */
export const rawContracts = {
    ...streamContracts,
};

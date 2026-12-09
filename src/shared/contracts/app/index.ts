/**
 * Each area file exports one `<area>Contracts` object. `tools/api-areas.mjs` spreads them, in file name order, into the
 * git-ignored `areas.generated.ts`, so adding an area edits no shared list; `src/api/app` binds each contract at the
 * same position.
 */
export { appContracts } from "./areas.generated";

/** The lifecycle Agent polls every 10 seconds; two quiet minutes means it is not coming. */
const SILENT_AFTER_MS = 2 * 60 * 1000;

export function isAgentSilent(lastSeenAt: Date | null) {
    return !lastSeenAt || Date.now() - lastSeenAt.getTime() > SILENT_AFTER_MS;
}

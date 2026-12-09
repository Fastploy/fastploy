/** One older than this has stopped or hangs; it writes one every 15 seconds. */
export const STALE_HEARTBEAT_MS = 60_000;
/** An API restart takes seconds, and the worker probes the gateway with each heartbeat. */
const GATEWAY_UNREACHABLE_MS = 2 * 60_000;

export function gatewayDown(unreachableSince: Date | null | undefined, now = new Date()): boolean {
    return !!unreachableSince && now.getTime() - unreachableSince.getTime() > GATEWAY_UNREACHABLE_MS;
}

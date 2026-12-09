import { fetch } from "undici";

const PROBE_TIMEOUT_MS = 5_000;

let unreachableSince: Date | undefined;

/** Only a worker reaches its Servers through another process's gateway, which can restart under it. */
const gatewayIsRemote = () => process.env.FP_ROLE?.trim() === "worker";

/**
 * The worker's heartbeat records since when the gateway does not answer, so a gateway that stays away shows in
 * `/api/health` even while no Server is being called.
 */
export async function probeGateway(): Promise<Date | undefined> {
    if (!gatewayIsRemote()) return undefined;
    const url = process.env.FP_AGENT_GATEWAY_INTERNAL_URL ?? "http://127.0.0.1:3901";
    try {
        const response = await fetch(`${url.replace(/\/$/, "")}/`, { signal: AbortSignal.timeout(PROBE_TIMEOUT_MS) });
        await response.body?.cancel();
        if (unreachableSince) {
            const seconds = Math.round((Date.now() - unreachableSince.getTime()) / 1000);
            console.info(`[Gateway] The Agent gateway answers again, after ${seconds} s without it.`);
        }
        unreachableSince = undefined;
    } catch {
        unreachableSince ??= new Date();
    }
    return unreachableSince;
}

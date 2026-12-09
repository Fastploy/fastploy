type RestartCheck =
    | { state: "RUNNING" }
    | { state: "PASSED" }
    /** A different kernel can fix it. */
    | { state: "FAILED"; reason: string };

/** How long a restarted Server's runtime may say it does not answer before the check fails. */
export const RUNTIME_GRACE_MS = 2 * 60_000;

/** Null for an Agent without the capability, whose check is the heartbeat alone. */
type RuntimeProbe = { checkedAt: Date | null; error: string | null } | null;

/**
 * A runtime still not answering two minutes on, or a container that cannot drop its privileges, fails the check as the
 * new kernel's fault, so the Server goes back to the kernel it ran before.
 */
export function restartCheck(
    cursor: { heartbeatAt: Date | null; runtimeHealthy: boolean | null } | null,
    checkingSince: Date,
    now: Date,
    probe: RuntimeProbe = null,
): RestartCheck {
    if (!cursor?.heartbeatAt || cursor.heartbeatAt <= checkingSince) return { state: "RUNNING" };
    if (!cursor.runtimeHealthy) {
        if (now.getTime() - checkingSince.getTime() < RUNTIME_GRACE_MS) return { state: "RUNNING" };
        return {
            state: "FAILED",
            reason: "Fastploy's runtime does not answer on the restarted Server, so it cannot run Apps.",
        };
    }
    if (!probe) return { state: "PASSED" };
    if (probe.error) {
        return { state: "FAILED", reason: `Fastploy's runtime check failed on the restarted Server: ${probe.error}` };
    }
    return probe.checkedAt ? { state: "PASSED" } : { state: "RUNNING" };
}

import { computeFleetStatus } from "@/shared/status/compute";

type ComputeSummary = { status: string; serverCount?: number; appCount: number };

/** "All 2 Compute connected · 5 Servers · 12 Apps", or which need attention first. */
export function fleetLine(computes: ComputeSummary[]) {
    if (computes.length === 0) return "Where your Apps run. Connect your Servers to start.";
    const status = computeFleetStatus(computes.map(({ status }) => ({ status, count: 1 })));
    const servers = computes.reduce((sum, { serverCount }) => sum + (serverCount ?? 0), 0);
    const apps = computes.reduce((sum, { appCount }) => sum + appCount, 0);
    const plural = (count: number, word: string) => `${count} ${word}${count === 1 ? "" : "s"}`;
    const state =
        status.attentionLine ??
        (status.connected === status.total
            ? status.total === 1
                ? "Connected"
                : `All ${status.total} connected`
            : `${status.connected} of ${status.total} connected`);
    return [state, servers > 0 && plural(servers, "Server"), plural(apps, "App")].filter(Boolean).join(" · ");
}

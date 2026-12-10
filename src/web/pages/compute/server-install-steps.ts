import type { AgentProgress, ServerInstallState } from "@/shared/agent-protocol/v1/enroll";
import type { StatusTone } from "@/shared/status/tone";

/** Each install step in the words the dashboard uses for it. */
export const installStepLabels: Record<AgentProgress["step"], string> = {
    preflight: "Check the Server",
    enroll: "Join the Compute",
    session: "Connect to Fastploy",
    packages: "Install system packages",
    firewall: "Turn on the firewall",
    volumes: "Prepare storage for volumes",
    mesh: "Join the private network",
    runtime: "Start the container runtime",
    network: "Set up the container network",
    proxy: "Start the proxy",
    checks: "Run the final checks",
    installed: "Installed",
};

export const installBadges: Record<ServerInstallState["state"], { label: string; tone: StatusTone }> = {
    INSTALLING: { label: "Installing", tone: "info" },
    SILENT: { label: "Install stopped", tone: "warning" },
    FAILED: { label: "Install failed", tone: "destructive" },
};

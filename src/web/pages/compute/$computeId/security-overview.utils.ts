import { type FirewallRuleView, parsePorts } from "@/shared/model/compute-lockdown.model";
import type { ServerSecurityView, ServerSshState } from "@/shared/model/server-security.model";

type Server = Pick<
    ServerSecurityView,
    "nodeId" | "name" | "status" | "publicIpv4" | "scannedAt" | "openTcpPorts" | "findings" | "ssh"
>;

const SSH_PORT = 22;

/** The ports the outside scans reached: one line when every scanned Server agrees, otherwise one per group. */
export function openFromInternet(servers: Server[]): { ports: string; servers: string | null }[] {
    const groups = new Map<string, string[]>();
    for (const server of servers) {
        if (server.openTcpPorts === null) continue;
        const ports = server.openTcpPorts.join(", ") || "None";
        groups.set(ports, [...(groups.get(ports) ?? []), server.name]);
    }
    if (groups.size === 1) return [{ ports: [...groups.keys()][0], servers: null }];
    return Array.from(groups, ([ports, names]) => ({ ports, servers: names.join(", ") }));
}

/** Why part of the summary is missing or may be wrong, each with the Servers it concerns. */
export function securityGaps(servers: Server[]): { label: string; servers: string }[] {
    const installed = (server: Server) => server.status !== "NOT_INSTALLED";
    const gaps: [string, (server: Server) => boolean][] = [
        ["Install not finished", (server) => !installed(server)],
        ["Waiting for a Fastploy OS update", (server) => server.status === "UPDATE_AGENT"],
        ["Waiting for the first report", (server) => server.status === "WAITING"],
        ["Report out of date", (server) => server.findings.some((finding) => finding.id === "report-outdated")],
        [
            "Behind NAT or without a public address, so not scanned from outside",
            (server) => installed(server) && !server.publicIpv4,
        ],
        ["Not scanned from outside yet", (server) => installed(server) && !!server.publicIpv4 && !server.scannedAt],
    ];
    return gaps
        .map(([label, applies]) => ({
            label,
            servers: servers
                .filter(applies)
                .map(({ name }) => name)
                .join(", "),
        }))
        .filter(({ servers }) => servers !== "");
}

const sshLabels: Record<ServerSshState, string> = {
    OFF: "off",
    KEYS_ONLY: "keys only",
    PASSWORDS: "accepts passwords",
    PASSWORDS_KEPT: "passwords kept because no account has a key",
};

/** "SSH: off on 2 of 3 Servers, keys only on 1", from the current reports; undefined while none has one. */
export function sshSummary(servers: Server[]): string | undefined {
    if (!servers.some((server) => server.ssh)) return undefined;
    if (servers.length === 1) return `SSH: ${sshLabels[servers[0].ssh as ServerSshState]}`;
    const counts = new Map<string, number>();
    for (const { ssh } of servers) {
        const label = ssh ? sshLabels[ssh] : "not reported";
        counts.set(label, (counts.get(label) ?? 0) + 1);
    }
    const [first, ...rest] = Array.from(counts, ([label, count]) => `${label} on ${count}`);
    return `SSH: ${[`${first} of ${servers.length} Servers`, ...rest].join(", ")}`;
}

/**
 * For a rule that opens TCP 22: whether SSH runs behind it on the Servers it applies to. Says nothing unless
 * every one of them has a current report, and nothing when SSH runs on all of them.
 */
export function sshRuleNote(
    rule: Pick<FirewallRuleView, "locked" | "protocols" | "ports" | "nodeId">,
    servers: Server[],
): string | undefined {
    const ports = parsePorts(rule.ports);
    if (rule.locked || rule.protocols !== "TCP" || !ports || ports[0] > SSH_PORT || ports[1] < SSH_PORT) return;
    const covered = servers.filter((server) => rule.nodeId === null || server.nodeId === rule.nodeId);
    if (covered.length === 0 || covered.some((server) => server.ssh === null)) return;
    const off = covered.filter((server) => server.ssh === "OFF").length;
    if (off === 0) return;
    if (off < covered.length) return `SSH is off on ${off} of ${covered.length} Servers.`;
    const where = rule.nodeId === null && covered.length > 1 ? "every Server" : covered[0].name;
    const silent = covered.every((server) => server.openTcpPorts !== null && !server.openTcpPorts.includes(SSH_PORT));
    return `SSH is off on ${where}${silent ? ", so nothing answers on port 22" : ""}.`;
}

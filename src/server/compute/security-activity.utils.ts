import type { FirewallRuleFormModel, Lockdown } from "@/shared/model/compute-lockdown.model";

const LOCKDOWN_LABELS: Record<Lockdown, string> = { OFF: "Off", STANDARD: "Standard", STRICT: "Strict" };
const KEEP_OPEN_LABELS: Record<FirewallRuleFormModel["keepOpen"], string> = {
    HOUR: " for an hour",
    DAY: " for a day",
    WEEK: " for a week",
    ALWAYS: "",
};

export function describeLockdown(lockdown: Lockdown) {
    return `Set the lockdown to ${LOCKDOWN_LABELS[lockdown]}`;
}

export function describeFirewallRule(rule: FirewallRuleFormModel) {
    const source = rule.source ? `to ${rule.source}` : "to anyone";
    const where = rule.nodeId ? "on one Server" : "on every Server";
    return `Opened ${rule.protocol} ${rule.ports} ${source} ${where}${KEEP_OPEN_LABELS[rule.keepOpen]}`;
}

export function describeRemovedRule(rule: {
    protocol: string;
    portStart: number;
    portEnd: number;
    source: string | null;
    node: { name: string } | null;
}) {
    const ports = rule.portStart === rule.portEnd ? `${rule.portStart}` : `${rule.portStart}-${rule.portEnd}`;
    const source = rule.source ? `to ${rule.source}` : "to anyone";
    const where = rule.node ? `on ${rule.node.name}` : "on every Server";
    return `Removed the firewall rule ${rule.protocol} ${ports} ${source} ${where}`;
}

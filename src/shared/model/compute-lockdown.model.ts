import * as z from "zod";

export const lockdownZodModel = z.enum(["OFF", "STANDARD", "STRICT"]);
export type Lockdown = z.infer<typeof lockdownZodModel>;

const firewallProtocolZodModel = z.enum(["TCP", "UDP"]);
type FirewallProtocol = z.infer<typeof firewallProtocolZodModel>;

/**
 * Ports a rule may not open: 80 and 443, which Fastploy opens itself and Web traffic blocking may keep to Cloudflare.
 * Everything else the runtime uses listens only on the private network or the Server itself, and the private network's
 * UDP port is open already.
 */
const FASTPLOY_PORTS: Record<FirewallProtocol, [number, number][]> = {
    TCP: [
        [80, 80],
        [443, 443],
    ],
    UDP: [],
};

/** Services that should not face the whole internet: databases, caches, file sharing and remote desktops. */
export const SENSITIVE_PORTS = new Set([
    21, 23, 25, 110, 111, 135, 139, 445, 1433, 1521, 2375, 2376, 3306, 3389, 5432, 5900, 5984, 6379, 9042, 9200, 9300,
    11211, 27017, 27018,
]);

const IPV4_OCTET = "(25[0-5]|2[0-4]\\d|1\\d\\d|[1-9]?\\d)";
const IPV4 = new RegExp(`^${IPV4_OCTET}(\\.${IPV4_OCTET}){3}$`);

function isIpv6(value: string) {
    if (!value.includes(":") || !/^[0-9a-fA-F:.]+$/.test(value)) return false;
    try {
        return new URL(`http://[${value}]`).hostname.length > 2;
    } catch {
        return false;
    }
}

/** An IPv4 or IPv6 address, optionally with a prefix length: 203.0.113.7, 198.51.100.0/24, 2001:db8::/32. */
export function isFirewallSource(value: string) {
    const [address, prefix, extra] = value.split("/");
    if (extra !== undefined) return false;
    const ipv4 = IPV4.test(address);
    if (!ipv4 && !isIpv6(address)) return false;
    if (prefix === undefined) return true;
    if (!/^\d{1,3}$/.test(prefix)) return false;
    return Number(prefix) <= (ipv4 ? 32 : 128);
}

/**
 * A visitor's address as a firewall source, or undefined when it is none. An IPv4 address an IPv6 socket
 * reports (::ffff:203.0.113.7) becomes plain IPv4. A single address needs no prefix: it allows that address.
 */
export function visitorFirewallSource(address: string | undefined) {
    const value = address?.trim().replace(/^::ffff:(?=\d+\.\d+\.\d+\.\d+$)/i, "");
    return value && !value.includes("/") && isFirewallSource(value) ? value : undefined;
}

/** "5432" or "30000-30100" as a range; undefined when it is not one. */
export function parsePorts(value: string): [number, number] | undefined {
    const match = /^(\d{1,5})(?:-(\d{1,5}))?$/.exec(value.trim());
    if (!match) return undefined;
    const start = Number(match[1]);
    const end = Number(match[2] ?? match[1]);
    if (start < 1 || end > 65535 || start > end) return undefined;
    return [start, end];
}

export function overlapsFastployPorts(protocol: FirewallProtocol, [start, end]: [number, number]) {
    return FASTPLOY_PORTS[protocol].some(([low, high]) => start <= high && end >= low);
}

/** How long a new rule stays open: an hour, a day, a week, or until someone removes it. */
export const KEEP_OPEN_MS = { HOUR: 3_600_000, DAY: 86_400_000, WEEK: 604_800_000, ALWAYS: null } as const;
const keepOpenZodModel = z.enum(["HOUR", "DAY", "WEEK", "ALWAYS"]);

export const firewallRuleFormZodModel = z
    .object({
        ports: z.string().trim().min(1, "Enter a port."),
        protocol: firewallProtocolZodModel,
        /** Empty allows every address. */
        source: z.string().trim().max(64).optional(),
        /** Empty applies to every Server. */
        nodeId: z.string().optional(),
        description: z.string().trim().max(80).optional(),
        keepOpen: keepOpenZodModel,
    })
    .superRefine((rule, context) => {
        const ports = parsePorts(rule.ports);
        if (!ports) {
            context.addIssue({
                code: "custom",
                path: ["ports"],
                message: "Enter a port from 1 to 65535, or a range such as 30000-30100.",
            });
        } else if (overlapsFastployPorts(rule.protocol, ports)) {
            context.addIssue({
                code: "custom",
                path: ["ports"],
                message: "Fastploy reserves this port.",
            });
        }
        if (rule.source && !isFirewallSource(rule.source)) {
            context.addIssue({
                code: "custom",
                path: ["source"],
                message: "Enter an IP address or a range such as 203.0.113.0/24, or leave it empty for anyone.",
            });
        }
    });

export type FirewallRuleFormModel = z.infer<typeof firewallRuleFormZodModel>;

/** One row of the Compute's firewall. Locked rows are opened by Fastploy and cannot be removed. */
export type FirewallRuleView = {
    id: string;
    locked: boolean;
    label: string;
    protocols: string;
    ports: string;
    /** null allows every address. */
    source: string | null;
    /** null applies to every Server. */
    nodeId: string | null;
    serverName: string | null;
    /** When a temporary rule closes, as an ISO string; null when it stays open. */
    expiresAt: string | null;
};

export type ServerLockdownStatus = {
    nodeId: string;
    name: string;
    status: "APPLIED" | "APPLYING" | "FAILED" | "UPDATE_AGENT";
    /** When it applied the lockdown, or when its last try failed. */
    at: string | null;
    error: string | null;
    sshPasswordKept: boolean;
};

export type ComputeLockdownView = {
    lockdown: Lockdown;
    servers: ServerLockdownStatus[];
    rules: FirewallRuleView[];
    serverOptions: { id: string; name: string }[];
};

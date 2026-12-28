import { formatBytes, formatBytesOf, formatCores, formatCoresOf } from "@/shared/format/number";
import type { ComputeServerModel } from "@/shared/model/compute-management.model";
import { type ServerRole, serverRolesOf } from "@/shared/model/server-info.model";
import { computeResilience, type ShortestRoom } from "@/shared/utils/compute-resilience.utils";
import { diskUsage } from "@/shared/utils/disk-usage.utils";
import { USAGE_LEVELS } from "@/web/lib/utils/usage-tone.utils";

/** A Server as the Compute pages draw it: its state, its use of each measure, its size and roles. */
export type ServerView = {
    name: string;
    state: "online" | "offline" | "lost";
    cpu?: number;
    memory?: number;
    disk?: number;
    /** "8 CPU · 32 GB · 240 GB", once the Server has reported its size. */
    size?: string;
    roles: ServerRole[];
    /** The address its Compute's DNS lists it at, and its system, for the name's tooltip. */
    ip?: string;
    system?: string;
    forgettable: boolean;
    /** What its Agent says is wrong, while it is connected: "Firewall not working", "Low disk". */
    problems: string[];
};

export type Measure = "cpu" | "memory" | "disk";

/** Where each measure takes the warn colour: the Organization's Usage Alert level, or the product's own. */
export type UsageLevels = Record<Measure, number>;

export const DEFAULT_LEVELS: UsageLevels = {
    cpu: USAGE_LEVELS.cpuPercent.warn,
    memory: USAGE_LEVELS.ramPercent.warn,
    disk: USAGE_LEVELS.diskPercent.warn,
};

export const MEASURE_NAMES: Record<Measure, string> = { cpu: "CPU", memory: "Memory", disk: "Disk" };

/** "CPU", "memory", "disk", as they read inside a sentence. */
const inline = (measure: Measure) => (measure === "cpu" ? "CPU" : measure);

const share = (used: number, capacity: number) => (capacity > 0 ? Math.round((used / capacity) * 100) : undefined);

function sizeOf(server: ComputeServerModel) {
    const { resources } = server;
    const cores = resources?.cpuCapacity ?? (server.cpuMillis === null ? undefined : server.cpuMillis / 1000);
    const memory = resources?.ramCapacity ?? server.memoryBytes ?? undefined;
    if (cores === undefined || memory === undefined) return undefined;
    const disk = resources?.diskUsageCapacity;
    return [formatCores(cores), formatBytes(memory), disk ? formatBytes(disk) : undefined].filter(Boolean).join(" · ");
}

/** "Ubuntu 26.04 · arm64", from what the Server's Agent said at its last hello. */
function systemOf({ os, architecture }: Pick<ComputeServerModel, "os" | "architecture">) {
    const name = os?.replace(/^ubuntu/i, "Ubuntu");
    return [name, architecture].filter(Boolean).join(" · ") || undefined;
}

export function serverView(server: ComputeServerModel): ServerView {
    const { resources } = server;
    const disk = resources?.diskUsageCapacity ? diskUsage(resources) : undefined;
    return {
        name: server.name,
        state: server.connected ? "online" : server.lost ? "lost" : "offline",
        cpu: resources ? share(resources.cpuUsage, resources.cpuCapacity) : undefined,
        memory: resources ? share(resources.ramUsage, resources.ramCapacity) : undefined,
        disk: disk ? share(disk.used, disk.capacity) : undefined,
        size: sizeOf(server),
        roles: serverRolesOf(server.roles),
        ip: server.ip ?? undefined,
        system: systemOf(server),
        forgettable: server.forgettable,
        // A Server that isn't connected reports nothing, so what it said last may no longer hold.
        problems: server.connected ? healthProblems(server) : [],
    };
}

/** "26 of 289 GB disk used" over every Server that reports its disk. */
export function diskLine(servers: ComputeServerModel[]) {
    const { used, capacity } = diskUsage(...servers.flatMap(({ resources }) => resources ?? []));
    return capacity > 0 ? `${formatBytesOf(used, capacity)} disk used` : undefined;
}

/** "11.2 of 32 GB" or "0.43 of 8 CPU" beside a measure, from what the Server reports. */
export function amountOf(server: ComputeServerModel, measure: Measure) {
    const { resources } = server;
    if (!resources) return undefined;
    if (measure === "cpu") return formatCoresOf(resources.cpuUsage, resources.cpuCapacity);
    if (measure === "memory") return formatBytesOf(resources.ramUsage, resources.ramCapacity);
    if (!resources.diskUsageCapacity) return undefined;
    const disk = diskUsage(resources);
    return formatBytesOf(disk.used, disk.capacity);
}

/**
 * What a lost or offline Server's absence means. The Replicas of Apps without a Volume start on the others, if any is up;
 * an offline Server has gone quiet, and counts as lost if it stays so.
 */
export function downLine(state: "lost" | "offline", othersUp: boolean) {
    if (state === "offline") return "Fastploy hasn't heard from it. If it stays quiet, it counts as lost.";
    return othersUp
        ? "Its Apps without a Volume run on the other Servers. Those with one, and databases, wait for it or come back from a Backup."
        : "Its Apps are down until it is back: no other Server is up to take them.";
}

/** The measure furthest past its level, if any is at or past it. */
export function pastLevel(server: ServerView, levels: UsageLevels): Measure | undefined {
    const past = (["disk", "memory", "cpu"] as const).filter((key) => (server[key] ?? -1) >= levels[key]);
    return past.sort((a, b) => (server[b] ?? 0) - levels[b] - ((server[a] ?? 0) - levels[a]))[0];
}

type Tone = "ok" | "warn" | "danger";

/** A Server's word: Lost, Offline, what its Agent says is wrong, the measure past its level ("Disk 86%"), or Online. */
export function serverStatus(server: ServerView, levels: UsageLevels): { tone: Tone; text: string; measure?: Measure } {
    if (server.state === "lost") return { tone: "danger", text: "Lost" };
    if (server.state === "offline") return { tone: "warn", text: "Offline" };
    if (server.problems.length > 0) return { tone: "warn", text: server.problems[0] };
    const measure = pastLevel(server, levels);
    if (!measure) return { tone: "ok", text: "Online" };
    return { tone: "warn", text: `${MEASURE_NAMES[measure]} ${server[measure]}%`, measure };
}

/** One line of the rollup, with the Servers it is about, which its link or tooltip names. */
type RollupPart = { tone: Tone; text: string; servers: ServerView[] };

export type Rollup = RollupPart & { also?: RollupPart };

/** "fsn-3 disk 86%", "2 disks over 85%", "3 Servers over a usage level". */
function usageWords(warn: ServerView[], levels: UsageLevels) {
    if (warn.length === 1) {
        const [server] = warn;
        const measure = pastLevel(server, levels) ?? "cpu";
        return `${server.name} ${inline(measure)} ${server[measure]}%`;
    }
    const kinds = [...new Set(warn.map((server) => pastLevel(server, levels)))];
    if (kinds.length !== 1 || !kinds[0]) return `${warn.length} Servers over a usage level`;
    const [kind] = kinds;
    return kind === "disk"
        ? `${warn.length} disks over ${levels.disk}%`
        : `${warn.length} Servers' ${inline(kind)} over ${levels[kind]}%`;
}

/** "fsn-2 lost", "2 Servers offline". */
function downWords(down: ServerView[], word: string) {
    return down.length === 1 ? `${down[0].name} ${word}` : `${down.length} Servers ${word}`;
}

/** "fsn-3: Firewall not working", "2 Servers need a look". */
function problemWords(unwell: ServerView[]) {
    return unwell.length === 1 ? `${unwell[0].name}: ${unwell[0].problems[0]}` : `${unwell.length} Servers need a look`;
}

/** The worst Server state wins, with its count; the next worst rides along as `also`. */
export function rollup(servers: ServerView[], levels: UsageLevels): Rollup {
    const lost = servers.filter(({ state }) => state === "lost");
    const offline = servers.filter(({ state }) => state === "offline");
    const online = servers.filter(({ state }) => state === "online");
    const unwell = online.filter(({ problems }) => problems.length > 0);
    const warn = online.filter((server) => server.problems.length === 0 && pastLevel(server, levels));
    const lines: RollupPart[] = [
        ...(lost.length > 0 ? [{ tone: "danger" as const, text: downWords(lost, "lost"), servers: lost }] : []),
        ...(offline.length > 0
            ? [{ tone: "warn" as const, text: downWords(offline, "offline"), servers: offline }]
            : []),
        ...(unwell.length > 0 ? [{ tone: "warn" as const, text: problemWords(unwell), servers: unwell }] : []),
        ...(warn.length > 0 ? [{ tone: "warn" as const, text: usageWords(warn, levels), servers: warn }] : []),
    ];
    const [first, second] = lines;
    if (!first) return { tone: "ok", text: servers.length === 1 ? "Online" : "All online", servers: [] };
    return { ...first, also: second };
}

const names = (list: string[]) =>
    list.length < 2 ? list.join("") : `${list.slice(0, -1).join(", ")} and ${list.at(-1)}`;

/** "3 Servers", "1 Server". */
export const serversWord = (count: number) => `${count} ${count === 1 ? "Server" : "Servers"}`;

/**
 * What losing a Server would do, in the design's words: "Survives losing 1 Server", "No failover: 1 Server", or
 * "Failover used up until fsn-2 is back". The words are `computeResilience`'s, which the Overview says too. With no
 * Server up, nothing is left to fail over to, and that comes first.
 */
export function failover(
    servers: Pick<ComputeServerModel, "name" | "connected">[],
    shortestRoom: ShortestRoom = null,
): {
    tone: "ok" | "warn" | "danger" | "muted";
    text: string;
    detail: string;
} {
    if (servers.length === 0) return { tone: "muted", text: "No Servers yet", detail: "Add a Server to run Apps on." };
    const down = servers.filter(({ connected }) => !connected).map(({ name }) => name);
    if (down.length === servers.length) {
        return {
            tone: "danger",
            text: servers.length === 1 ? `Down until ${down[0]} is back` : "Every Server is down",
            detail: "Its Apps are down until a Server is back.",
        };
    }
    if (servers.length === 1) {
        return {
            tone: "muted",
            text: "No failover: 1 Server",
            detail: `If ${servers[0].name} goes down, its Apps stop until it is back. Add a second Server to keep them serving.`,
        };
    }
    if (down.length > 0) {
        return {
            tone: "warn",
            text: `Failover used up until ${names(down)} ${down.length === 1 ? "is" : "are"} back`,
            detail: computeResilience(servers).detail,
        };
    }
    const { title, detail, tone } = computeResilience(servers, shortestRoom);
    return { tone: tone === "warning" ? "warn" : "ok", text: title, detail };
}

/** "3 Servers → 4 · more room when a Server is lost": what adding one more Server does to a Compute. */
export function addOutcome(count: number) {
    const after = `${count === 0 ? "No Servers" : serversWord(count)} → ${count + 1}`;
    if (count === 0) return `${after} · no failover until a second Server`;
    if (count === 1) return `${after} · gains failover`;
    return `${after} · more room when a Server is lost`;
}

/**
 * What is wrong with a Server, in one line. Containers start only while the firewall works, so when neither does,
 * the firewall is named as the cause. Until its install sets up containerd, its containers cannot answer yet.
 */
function healthProblems(
    server: Pick<
        ComputeServerModel,
        "memoryOk" | "diskOk" | "pidOk" | "runtimeHealthy" | "firewallOk" | "containerdVersion"
    >,
) {
    const runtimeDown = Boolean(server.containerdVersion) && server.runtimeHealthy === false;
    return [
        !server.firewallOk && (runtimeDown ? "Firewall not working (its Apps are down)" : "Firewall not working"),
        !server.memoryOk && "Low memory",
        !server.diskOk && "Low disk",
        !server.pidOk && "Too many processes",
        server.firewallOk && runtimeDown && "Containers not answering",
    ].filter((problem): problem is string => Boolean(problem));
}

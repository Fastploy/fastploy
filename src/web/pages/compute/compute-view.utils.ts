import { formatMetricBytes } from "@/shared/format/number";
import type { ComputeServerModel } from "@/shared/model/compute-management.model";
import { type ServerRole, serverRolesOf } from "@/shared/model/server-info.model";
import { computeResilience } from "@/shared/utils/compute-resilience.utils";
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

const cpus = (cores: number) => `${Number(cores.toFixed(1))} CPU`;

function sizeOf(server: ComputeServerModel) {
    const { resources } = server;
    const cores = resources?.cpuCapacity ?? (server.cpuMillis === null ? undefined : server.cpuMillis / 1000);
    const memory = resources?.ramCapacity ?? server.memoryBytes ?? undefined;
    if (cores === undefined || memory === undefined) return undefined;
    const disk = resources?.diskUsageCapacity;
    return [cpus(cores), formatMetricBytes(memory), disk ? formatMetricBytes(disk) : undefined]
        .filter(Boolean)
        .join(" · ");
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
    };
}

/** "138 of 160 GB": what a disk's share is of. */
export function diskAmount(server: ComputeServerModel) {
    const { resources } = server;
    if (!resources?.diskUsageCapacity) return undefined;
    const { used, capacity } = diskUsage(resources);
    return `${formatMetricBytes(used)} of ${formatMetricBytes(capacity)}`;
}

/** The measure furthest past its level, if any is at or past it. */
export function pastLevel(server: ServerView, levels: UsageLevels): Measure | undefined {
    const past = (["disk", "memory", "cpu"] as const).filter((key) => (server[key] ?? -1) >= levels[key]);
    return past.sort((a, b) => (server[b] ?? 0) - levels[b] - ((server[a] ?? 0) - levels[a]))[0];
}

type Tone = "ok" | "warn" | "danger";

/** A Server's word: Lost, Offline, the measure past its level ("Disk 86%"), or Online. */
export function serverStatus(server: ServerView, levels: UsageLevels): { tone: Tone; text: string; measure?: Measure } {
    if (server.state === "lost") return { tone: "danger", text: "Lost" };
    if (server.state === "offline") return { tone: "warn", text: "Offline" };
    const measure = pastLevel(server, levels);
    if (!measure) return { tone: "ok", text: "Online" };
    return { tone: "warn", text: `${MEASURE_NAMES[measure]} ${server[measure]}%`, measure };
}

export type Rollup = { tone: Tone; text: string; also?: string; lost: ServerView[]; warn: ServerView[] };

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

/** The worst Server state wins, with its count; the next worst rides along as `also`. */
export function rollup(servers: ServerView[], levels: UsageLevels): Rollup {
    const lost = servers.filter(({ state }) => state === "lost");
    const offline = servers.filter(({ state }) => state === "offline");
    const warn = servers.filter((server) => server.state === "online" && pastLevel(server, levels));
    const lines = [
        lost.length > 0 && { tone: "danger" as const, text: downWords(lost, "lost") },
        offline.length > 0 && { tone: "warn" as const, text: downWords(offline, "offline") },
        warn.length > 0 && { tone: "warn" as const, text: usageWords(warn, levels) },
    ].filter((line) => line !== false);
    const [first, second] = lines;
    if (!first) return { tone: "ok", text: servers.length === 1 ? "Online" : "All online", lost, warn };
    return { ...first, also: second?.text, lost: [...lost, ...offline], warn };
}

const names = (list: string[]) =>
    list.length < 2 ? list.join("") : `${list.slice(0, -1).join(", ")} and ${list.at(-1)}`;

const serverWord = (count: number) => `${count} ${count === 1 ? "Server" : "Servers"}`;

/**
 * What losing a Server would do, in the design's words: "Survives losing 1 Server", "No failover: 1 Server", or
 * "Failover used up until fsn-2 is back". The count is `computeResilience`'s, which the Overview says too.
 */
export function failover(servers: Pick<ComputeServerModel, "name" | "connected">[]): {
    tone: "ok" | "warn" | "muted";
    text: string;
    detail: string;
} {
    if (servers.length === 0) return { tone: "muted", text: "No Servers yet", detail: "Add a Server to run Apps on." };
    const down = servers.filter(({ connected }) => !connected).map(({ name }) => name);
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
    const { title, detail } = computeResilience(servers);
    return { tone: "ok", text: title, detail };
}

/** "3 Servers", "1 Server". */
export const serversWord = serverWord;

/** "3 Servers → 4 · still survives losing 1 Server": what adding one more Server does to a Compute. */
export function addOutcome(count: number) {
    const after = `${count === 0 ? "No Servers" : serverWord(count)} → ${count + 1}`;
    if (count === 0) return `${after} · no failover until a second Server`;
    if (count === 1) return `${after} · gains failover`;
    const before = Math.floor(count / 2);
    const next = Math.floor((count + 1) / 2);
    return next > before
        ? `${after} · survives losing ${serverWord(next)}`
        : `${after} · still survives losing ${serverWord(next)}`;
}

/**
 * What is wrong with a Server, in one line. Containers start only while the firewall works, so when neither does,
 * the firewall is named as the cause. Until its install sets up containerd, its containers cannot answer yet.
 */
export function healthProblems(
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

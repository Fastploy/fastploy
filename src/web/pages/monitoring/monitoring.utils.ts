import type { OutputOf } from "@/shared/api/client";
import type { monitoringContracts } from "@/shared/contracts/app/monitoring";
import { formatByteRate, formatBytes, formatBytesOf, formatCores, formatPercent } from "@/shared/format/number";
import { METRIC_RANGES, type MetricRange, type ServerMetricPoint } from "@/shared/model/metrics.model";
import { USAGE_LEVELS } from "@/web/lib/utils/usage-tone.utils";

export type ServerUsage = OutputOf<typeof monitoringContracts.getServerUsage>[number];

/** The board's tabs: each a tile over the chart, and the measure the Servers' sparklines follow. */
export type UsageStat = "cpu" | "memory" | "network" | "disk";

/** A share of a Server's own capacity, the measure its bars, tiles and lines draw. */
export type ShareStat = Exclude<UsageStat, "network">;

export const STAT_NAMES: Record<UsageStat, string> = { cpu: "CPU", memory: "Memory", network: "Network", disk: "Disk" };

const LEVELS: Record<ShareStat, { warn: number; critical: number }> = {
    cpu: USAGE_LEVELS.cpuPercent,
    memory: USAGE_LEVELS.ramPercent,
    disk: USAGE_LEVELS.diskPercent,
};

/** A share's colour: none while healthy, amber from its warn level, red from its critical one. */
export function shareTone(share: number | undefined, stat: ShareStat): "warn" | "danger" | undefined {
    if (share === undefined) return undefined;
    const level = LEVELS[stat];
    if (share >= level.critical) return "danger";
    return share >= level.warn ? "warn" : undefined;
}

/** The share at which a measure turns amber, as the Servers' meters do. */
export const warnLevel = (stat: ShareStat) => LEVELS[stat].warn;

/** A tone's text colour, the product's utility classes. */
export function toneText(tone: "warn" | "danger" | undefined) {
    if (!tone) return undefined;
    return tone === "danger" ? "text-danger-text" : "text-warn-text";
}

export function percentOf(used: number, capacity: number) {
    return capacity > 0 ? (used / capacity) * 100 : 0;
}

/** One Server across every Compute, since two Compute may each have a Server of the same name. */
export const serverKey = (server: Pick<ServerUsage, "computeId" | "name">) => `${server.computeId}:${server.name}`;

/** What a Server uses now of what it has; a Server that reports no disk has no disk share. */
export function shareOf(server: ServerUsage, stat: ShareStat): number | undefined {
    if (stat === "cpu") return percentOf(server.cpuUsage, server.cpuCapacity);
    if (stat === "memory") return percentOf(server.ramUsage, server.ramCapacity);
    if (!server.diskUsageCapacity) return undefined;
    return percentOf(server.diskUsageAbsolut ?? 0, server.diskUsageCapacity);
}

/** A point's share of the same measure, for a Server's line. */
export function pointShare(point: ServerMetricPoint, stat: ShareStat) {
    if (stat === "cpu") return percentOf(point.cpuCores, point.cpuCapacity);
    if (stat === "memory") return percentOf(point.memoryBytes, point.memoryCapacity);
    return percentOf(point.diskUsedBytes, point.diskCapacity);
}

/** The busiest first by the measure; the network tab, which has no share per Server, orders by CPU. */
export function busiestFirst(servers: ServerUsage[], stat: UsageStat) {
    const by: ShareStat = stat === "network" ? "cpu" : stat;
    return [...servers].sort((a, b) => (shareOf(b, by) ?? -1) - (shareOf(a, by) ?? -1));
}

const plural = (count: number, noun: string) => `${count} ${noun}${count === 1 ? "" : "s"}`;

/** "8 CPU · 32 GB · 240 GB": the Server's size, the line under its name. */
export function serverSize(server: ServerUsage) {
    const disk = server.diskUsageCapacity ? ` · ${formatBytes(server.diskUsageCapacity)}` : "";
    return `${formatCores(server.cpuCapacity)} · ${formatBytes(server.ramCapacity)}${disk}`;
}

export type StatTile = {
    stat: UsageStat;
    /** The worst Server's share, or the network's throughput out. */
    value?: string;
    unit?: string;
    /** The Server the value is of, when there are several. */
    who?: string;
    context: string;
    tone?: "warn" | "danger";
};

function shareTile(servers: ServerUsage[], stat: ShareStat, context: (several: string) => string): StatTile {
    const measured = servers.filter((server) => shareOf(server, stat) !== undefined);
    const [worst] = busiestFirst(measured, stat);
    if (!worst) return { stat, context: "No data" };
    const share = shareOf(worst, stat) ?? 0;
    const tone = shareTone(share, stat);
    const several = measured.length > 1;
    return {
        stat,
        value: `${Math.round(share)}`,
        unit: "%",
        who: several ? worst.name : undefined,
        context: context(several ? `Average ${formatPercent(averageShare(measured, stat))} · ` : ""),
        tone,
    };
}

/** The share of everything in view in use: the Servers' total used over their total capacity. */
function averageShare(servers: ServerUsage[], stat: ShareStat) {
    const sum = (pick: (server: ServerUsage) => number) => servers.reduce((total, server) => total + pick(server), 0);
    if (stat === "cpu")
        return percentOf(
            sum((s) => s.cpuUsage),
            sum((s) => s.cpuCapacity),
        );
    if (stat === "memory")
        return percentOf(
            sum((s) => s.ramUsage),
            sum((s) => s.ramCapacity),
        );
    return percentOf(
        sum((s) => s.diskUsageAbsolut ?? 0),
        sum((s) => s.diskUsageCapacity ?? 0),
    );
}

/**
 * The board's four tiles: each share leads with the worst Server and names it, the average under it; the network
 * tile is the newest point of the summed series, since a Server's usage now carries no network figures.
 */
export function statTiles(servers: ServerUsage[], latest: ServerMetricPoint | undefined): StatTile[] {
    const total = (pick: (server: ServerUsage) => number) => servers.reduce((sum, server) => sum + pick(server), 0);
    const cores = total((s) => s.cpuCapacity);
    const disk = total((s) => s.diskUsageCapacity ?? 0);
    return [
        shareTile(servers, "cpu", (average) => `${average}${formatCores(cores)}`),
        shareTile(
            servers,
            "memory",
            (average) =>
                `${average}${formatBytesOf(
                    total((s) => s.ramUsage),
                    total((s) => s.ramCapacity),
                )}`,
        ),
        networkTile(servers, latest),
        shareTile(
            servers,
            "disk",
            (average) =>
                `${average}${formatBytesOf(
                    total((s) => s.diskUsageAbsolut ?? 0),
                    disk,
                )}`,
        ),
    ];
}

/**
 * The network tile is the newest point of the summed series, so outside Live it is that point's average, which the
 * chart's head names ("1-minute averages"); its own line names the Servers summed: "1 MB/s in · all 4 Servers".
 */
function networkTile(servers: ServerUsage[], latest: ServerMetricPoint | undefined): StatTile {
    if (!latest) return { stat: "network", context: "No data" };
    const [value, unit] = formatByteRate(latest.networkOutBytesPerSecond).split(" ");
    // The line under the title says which Servers are summed; the chart's head says what the stored rows average.
    const scope = servers.length === 1 ? servers[0].name : `all ${servers.length} Servers`;
    return {
        stat: "network",
        value,
        unit: `${unit} out`,
        context: `${formatByteRate(latest.networkInBytesPerSecond)} in · ${scope}`,
    };
}

type UsagePast = { text: string; tone: "warn" | "danger"; server: ServerUsage };

/** Each Server's use at or past its amber level, the furthest past first: "fsn-3 disk 86%". */
export function usagePast(servers: ServerUsage[]): UsagePast[] {
    const words: Record<ShareStat, string> = { cpu: "CPU", memory: "memory", disk: "disk" };
    return servers
        .flatMap((server) =>
            (["cpu", "memory", "disk"] as const).flatMap((stat) => {
                const share = shareOf(server, stat);
                const tone = shareTone(share, stat);
                if (share === undefined || !tone) return [];
                return [{ text: `${server.name} ${words[stat]} ${formatPercent(share)}`, tone, server, over: share }];
            }),
        )
        .sort((a, b) => Number(b.tone === "danger") - Number(a.tone === "danger") || b.over - a.over)
        .map(({ over: _over, ...past }) => past);
}

/** The line under the title: what is in view, "4 Servers on 2 Compute", one Compute's Servers, or "1 of 2 Servers". */
export function scopeLine(servers: Pick<ServerUsage, "computeId">[], computeChosen: boolean, of?: number) {
    if (of !== undefined && of > servers.length) return `${servers.length} of ${plural(of, "Server")}`;
    if (computeChosen) return plural(servers.length, "Server");
    const computes = new Set(servers.map(({ computeId }) => computeId)).size;
    return `${plural(servers.length, "Server")} on ${computes} Compute`;
}

/** How a range's points were kept, the chart's note: stored rows are averages over their interval. */
export function rangeNote(range: MetricRange) {
    if (range === "live") return "Every 10 seconds";
    const notes = {
        MINUTE: "1-minute averages",
        FIVE_MINUTES: "5-minute averages",
        FIFTEEN_MINUTES: "15-minute averages",
        HOUR: "Hourly averages",
        SIX_HOURS: "6-hour averages",
    } as const;
    return notes[METRIC_RANGES[range].resolution];
}

/** The range in words, after a measure: "CPU, last hour". */
export function rangeWords(range: MetricRange) {
    const words: Record<MetricRange, string> = {
        live: "last 15 minutes",
        "1h": "last hour",
        "6h": "last 6 hours",
        "24h": "last 24 hours",
        "7d": "last 7 days",
        "30d": "last 30 days",
    };
    return words[range];
}

const DAY_MS = 24 * 60 * 60 * 1000;

type DiskTrend = {
    /** What the disk gained over the points, in bytes; a disk that shrank gained none. */
    grewBytes: number;
    /** Bytes a day at that rate, only over a range of a day or more, where a day's rate means something. */
    perDay?: number;
    /** Days until the disk is full at that rate. */
    daysLeft?: number;
};

/** A disk's growth over the range's points, and where that rate leads once the range is a day or longer. */
export function diskTrend(points: ServerMetricPoint[]): DiskTrend | undefined {
    const first = points.find(({ diskCapacity }) => diskCapacity > 0);
    const last = points.findLast(({ diskCapacity }) => diskCapacity > 0);
    if (!first || !last || first === last) return undefined;
    const grewBytes = Math.max(0, last.diskUsedBytes - first.diskUsedBytes);
    const span = last.at - first.at;
    if (span < DAY_MS * 0.9) return { grewBytes };
    const perDay = (grewBytes / span) * DAY_MS;
    const free = Math.max(0, last.diskCapacity - last.diskUsedBytes);
    return { grewBytes, perDay, daysLeft: perDay > 0 ? free / perDay : undefined };
}

/** "+1.2 GB", or "No change" for a disk that did not grow. */
export function grewText(bytes: number) {
    return bytes < 50 * 1024 ** 2 ? "No change" : `+${formatBytes(bytes)}`;
}

/** "full in about 7 days", "about 4 months of room", "over a year of room". */
export function roomText(daysLeft: number) {
    if (daysLeft <= 1.5) return "full in about a day";
    if (daysLeft <= 60) return `full in about ${Math.round(daysLeft)} days`;
    if (daysLeft <= 365) return `about ${Math.round(daysLeft / 30)} months of room`;
    return "over a year of room";
}

/** Empty lists from Compute Fastploy can't reach right now say so, instead of claiming there is nothing. */
export function unreachableTitle(computes: { id: string; name: string; status: string }[], selectedComputeId?: string) {
    const down = computes.filter(
        ({ id, status }) => status !== "READY" && (!selectedComputeId || id === selectedComputeId),
    );
    if (down.length === 0) return undefined;
    return down.length === 1 ? `Can't reach ${down[0].name}` : `Can't reach ${down.length} Compute`;
}

/** A Server's state as its Compute page says it, for the people who may read the Compute. */
export type ServerState = "online" | "offline" | "lost";

const SERVER_STATE_WORDS: Record<ServerState, string> = { online: "Online", offline: "Offline", lost: "Lost" };

/**
 * A Server's Status cell: its state, or for an online Server the use furthest past its level, as "Disk 86%" in that
 * level's colour, so the column says what needs looking at.
 */
export function serverStatusCell(
    state: ServerState,
    usage?: ServerUsage,
): { text: string; tone: "ok" | "warn" | "danger" } {
    if (state !== "online") return { text: SERVER_STATE_WORDS[state], tone: "danger" };
    const [past] = usage ? usagePast([usage]) : [];
    if (!past) return { text: SERVER_STATE_WORDS.online, tone: "ok" };
    const text = past.text.slice(usage?.name.length).trim();
    return { text: text.charAt(0).toUpperCase() + text.slice(1), tone: past.tone };
}

/** What the Compute page knows of a Server: its state, and its size for a Server that reports no usage. */
export type ServerFacts = { state: ServerState; size?: string };

/** A row of the Servers table: its usage now when it reports any, and its state when the person may read it. */
export type ServerRow = {
    key: string;
    name: string;
    computeId: string;
    computeName: string;
    usage?: ServerUsage;
    facts?: ServerFacts;
};

/**
 * Every Server in view: those reporting usage, then each one the Compute pages list that reports none, a lost or
 * offline one, so a Server that went quiet stays on the page instead of vanishing.
 */
export function serverRows(
    usage: ServerUsage[],
    facts: Map<string, ServerFacts & { name: string; computeId: string; computeName: string }> | undefined,
): ServerRow[] {
    const factsOf = (key: string): ServerFacts | undefined => {
        const known = facts?.get(key);
        return known && { state: known.state, size: known.size };
    };
    const rows: ServerRow[] = usage.map((server) => ({
        key: serverKey(server),
        name: server.name,
        computeId: server.computeId,
        computeName: server.computeName,
        usage: server,
        facts: factsOf(serverKey(server)),
    }));
    const reporting = new Set(rows.map(({ key }) => key));
    for (const [key, known] of facts ?? []) {
        if (reporting.has(key) || known.state === "online") continue;
        const { name, computeId, computeName } = known;
        rows.push({ key, name, computeId, computeName, facts: factsOf(key) });
    }
    return rows;
}

/** How many Servers the table lists before it folds the rest behind "Show all". */
export const SERVER_ROWS_SHOWN = 8;

/** Whether the table folds: folding away a single row saves nothing, as MoreRows does. */
export const serverRowsFold = (count: number) => count > SERVER_ROWS_SHOWN + 1;

const quietLast = (row: ServerRow) => (row.usage ? 0 : 1);

/**
 * The table's order. A short list stays put, by Compute and name, so a row doesn't jump as usage moves; a long one
 * puts the busiest for the board's measure first, since only they show. Either way a Server without usage is last.
 */
export function tableOrder(rows: ServerRow[], stat: UsageStat): ServerRow[] {
    if (!serverRowsFold(rows.length))
        return rows.toSorted(
            (a, b) =>
                quietLast(a) - quietLast(b) ||
                a.computeName.localeCompare(b.computeName) ||
                a.name.localeCompare(b.name),
        );
    const by: ShareStat = stat === "network" ? "cpu" : stat;
    const share = (row: ServerRow) => (row.usage ? (shareOf(row.usage, by) ?? -1) : -2);
    return rows.toSorted((a, b) => share(b) - share(a) || a.name.localeCompare(b.name));
}

/** "busiest CPU first", the folded table's order said beside its count. */
export function busiestWords(stat: UsageStat) {
    const words: Record<UsageStat, string> = { cpu: "CPU", memory: "memory", network: "CPU", disk: "disk" };
    return `busiest ${words[stat]} first`;
}

/** The Servers whose history the page reads: every one once expanded, else the rows on screen and the chosen lines. */
export function serversToRead(ordered: ServerUsage[], stat: UsageStat, open: boolean, picked: string[] = []) {
    if (open || !serverRowsFold(ordered.length)) return ordered;
    const shown = busiestFirst(ordered, stat).slice(0, SERVER_ROWS_SHOWN);
    const keys = new Set([...shown.map(serverKey), ...picked]);
    return ordered.filter((server) => keys.has(serverKey(server)));
}

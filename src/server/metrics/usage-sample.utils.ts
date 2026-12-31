import type { AgentProxyStats } from "@/shared/agent-protocol/v1/proxy";
import type { AgentRuntimeStats } from "@/shared/agent-protocol/v1/runtime";

/**
 * `startedAt` is when its source began counting, so a source new or restarted since the last sample counts from zero.
 * `rate` carries a derived rate to the next sample that sees no new reading.
 */
type Counter = {
    value: number;
    time: number;
    startedAt: number;
    rate?: number;
    /** A count that appears there first, after a read that saw it, is all new. */
    proxy?: string;
};

type ServerGauges = {
    cpuCapacity: number;
    memoryBytes: number;
    memoryCapacity: number;
    diskUsedBytes: number;
    diskCapacity: number;
};

type AppGauges = { memoryBytes: number; replicas: number; volumes: Map<string, number> };

/**
 * One Compute read at one moment, before rates. Counters are keyed `owner\tmetric\tsource`, where the owner is
 * `server:<name>` or `app:<id>` and the source is what counts on its own, such as a container or one Server's proxy.
 */
export type RawSample = {
    at: number;
    servers: Map<string, ServerGauges>;
    apps: Map<string, AppGauges>;
    counters: Map<string, Counter>;
    /** When not, request figures are unknown rather than zero. */
    trafficRead: boolean;
    proxies: Map<string, number>;
};

export type ServerUsage = {
    cpuCores: number;
    cpuCapacity: number;
    memoryBytes: number;
    memoryCapacity: number;
    diskUsedBytes: number;
    diskCapacity: number;
    networkInBytesPerSecond: number;
    networkOutBytesPerSecond: number;
};

export type AppUsage = {
    cpuCores: number;
    memoryBytes: number;
    networkInBytesPerSecond: number;
    networkOutBytesPerSecond: number;
    replicas: number;
    restarts: number;
    volumeUsedBytes: number | null;
    requests: number | null;
    responses2xx: number | null;
    responses3xx: number | null;
    responses4xx: number | null;
    responses5xx: number | null;
    responseSecondsSum: number | null;
    responseP95Seconds: number | null;
    /** Requests traffic protection refused before they reached the App, as 429 and 403 answers. */
    rateLimitedRequests: number | null;
    blockedRequests: number | null;
};

/** Rates over the interval, counts within it, gauges at its end. */
export type UsageSample = {
    at: number;
    intervalSeconds: number;
    servers: Map<string, ServerUsage>;
    apps: Map<string, AppUsage>;
    /** Only those compared with the previous sample. */
    replicaCpuCores: Map<string, number>;
    /** What each mounted Volume's filesystem uses, by its handle, as `df` counts it inside the Replica. */
    volumeUsedBytes: Map<string, number>;
};

export type SampledServer = { name: string; cpuCapacity: number; memoryCapacity: number };

/**
 * A Replica's row: its App, whether it is one of the App's own (not a database's pooler), whether it should run or is
 * on its way out, ready, and its restarts.
 */
export type SampledReplica = {
    id: string;
    appId: string;
    role: string;
    desiredState: string;
    ready: boolean;
    restarts: number;
    createdAt: Date;
};

/** Counters read as a rate per second; every other counter is summed as a count over the interval. */
const RATE_METRICS = new Set(["cpu", "rx", "tx"]);
const BUCKET_PREFIX = "le:";
const MICROSECONDS = 1e6;

export function emptySample(at: number): RawSample {
    return { at, servers: new Map(), apps: new Map(), counters: new Map(), trafficRead: false, proxies: new Map() };
}

function counterKey(owner: string, metric: string, source: string) {
    return `${owner}\t${metric}\t${source}`;
}

function appGauges(sample: RawSample, appId: string) {
    let gauges = sample.apps.get(appId);
    if (!gauges) {
        gauges = { memoryBytes: 0, replicas: 0, volumes: new Map() };
        sample.apps.set(appId, gauges);
    }
    return gauges;
}

export function readReplicas(sample: RawSample, replicas: SampledReplica[]) {
    const appOfContainer = new Map<string, string>();
    for (const replica of replicas) {
        appOfContainer.set(replica.id, replica.appId);
        // A database's connection pooler runs for the App, but is not one of its Replicas.
        if (replica.role !== "APP") continue;
        const gauges = appGauges(sample, replica.appId);
        // A draining or stopping Replica serves no new request, so it counts as ready nowhere (`app-live-status.utils.ts`).
        if (replica.ready && replica.desiredState === "RUN") gauges.replicas += 1;
        sample.counters.set(counterKey(`app:${replica.appId}`, "restarts", replica.id), {
            value: replica.restarts,
            time: sample.at,
            startedAt: replica.createdAt.getTime(),
        });
    }
    return appOfContainer;
}

export function readServerStats(
    sample: RawSample,
    server: SampledServer,
    stats: AgentRuntimeStats,
    appOfContainer: ReadonlyMap<string, string>,
) {
    const time = Date.parse(stats.at);
    const own = stats.server;
    sample.servers.set(server.name, {
        cpuCapacity: server.cpuCapacity,
        memoryBytes: own.memoryBytes,
        memoryCapacity: server.memoryCapacity,
        diskUsedBytes: own.diskUsedBytes,
        diskCapacity: own.diskCapacityBytes,
    });
    const owner = `server:${server.name}`;
    const booted = Date.parse(own.bootedAt);
    const count = (key: string, value: number | null, startedAt: number) => {
        if (value !== null) sample.counters.set(key, { value, time, startedAt });
    };
    count(counterKey(owner, "cpu", "server"), own.cpuUsageMicros, booted);
    count(counterKey(owner, "rx", "server"), own.networkRxBytes, booted);
    count(counterKey(owner, "tx", "server"), own.networkTxBytes, booted);
    for (const container of stats.containers) {
        const appId = appOfContainer.get(container.id);
        if (!appId) continue;
        const app = `app:${appId}`;
        // A run of unknown start counts once a later sample can compare it.
        const started = container.startedAt ? Date.parse(container.startedAt) : 0;
        count(counterKey(app, "cpu", container.id), container.cpuUsageMicros, started);
        count(counterKey(app, "rx", container.id), container.networkRxBytes, started);
        count(counterKey(app, "tx", container.id), container.networkTxBytes, started);
        const gauges = appGauges(sample, appId);
        gauges.memoryBytes += container.memoryBytes;
        // A volume bound by several containers is counted once.
        for (const volume of container.volumes) gauges.volumes.set(volume.volume, volume.usedBytes);
    }
}

/**
 * Latency buckets are made cumulative, as `histogramQuantile` reads them; all counted since the proxy started. Call it
 * for every proxy of the Compute, or none: the others alone undercount.
 */
export function readProxyStats(
    sample: RawSample,
    serverName: string,
    stats: AgentProxyStats,
    appIds: ReadonlySet<string>,
) {
    const startedAt = Date.parse(stats.startedAt);
    for (const [appId, { totals }] of Object.entries(stats.apps)) {
        if (!appIds.has(appId)) continue;
        const count = (metric: string, value: number) =>
            sample.counters.set(counterKey(`app:${appId}`, metric, `proxy:${serverName}`), {
                value,
                time: sample.at,
                startedAt,
                proxy: serverName,
            });
        count("requests", totals.requests);
        for (const [statusClass, value] of Object.entries(totals.responses)) count(statusClass, value);
        count("responseSeconds", totals.durationSeconds);
        count("rateLimited", totals.rateLimited);
        count("blocked", totals.blocked);
        let cumulative = 0;
        totals.buckets.forEach((value, index) => {
            cumulative += value;
            const bound = stats.latencyBuckets[index];
            count(`${BUCKET_PREFIX}${bound === undefined ? "+Inf" : bound}`, cumulative);
        });
    }
    sample.proxies.set(serverName, startedAt);
    sample.trafficRead = true;
}

/**
 * A restarted source or a counter that went down counts from zero; a new counter counts from zero only when its source
 * started since, or its proxy was read then too.
 */
function growth(previous: RawSample, key: string, counter: Counter) {
    const before = previous.counters.get(key);
    if (!before) {
        if (counter.proxy && previous.proxies.has(counter.proxy)) return { delta: counter.value, seconds: 0 };
        return counter.startedAt >= previous.at
            ? { delta: counter.value, seconds: (counter.time - counter.startedAt) / 1000 }
            : undefined;
    }
    if (counter.startedAt > before.time)
        return { delta: counter.value, seconds: (counter.time - counter.startedAt) / 1000 };
    const delta = counter.value < before.value ? counter.value : counter.value - before.value;
    return { delta, seconds: (counter.time - before.time) / 1000, previousRate: before.rate };
}

/** Each App container's CPU rate also goes on its own, by Replica ID. */
function sumCounters(previous: RawSample, current: RawSample) {
    const totals = new Map<string, Map<string, number>>();
    const containerCpu = new Map<string, number>();
    for (const [key, counter] of current.counters) {
        const change = growth(previous, key, counter);
        if (!change) continue;
        const [owner, metric, source] = key.split("\t");
        let amount = change.delta;
        if (RATE_METRICS.has(metric)) {
            // No new reading since the last sample: the source's last known rate still holds.
            counter.rate = change.seconds > 0 ? change.delta / change.seconds : (change.previousRate ?? 0);
            amount = counter.rate;
        }
        if (metric === "cpu" && owner.startsWith("app:")) containerCpu.set(source, amount / MICROSECONDS);
        let ownerTotals = totals.get(owner);
        if (!ownerTotals) {
            ownerTotals = new Map();
            totals.set(owner, ownerTotals);
        }
        ownerTotals.set(metric, (ownerTotals.get(metric) ?? 0) + amount);
    }
    return { totals, containerCpu };
}

/** Interpolated within the bucket as Prometheus does. Requests past the last finite bound count as that bound. */
export function histogramQuantile(buckets: Map<number, number>, quantile: number): number | null {
    const bounds = [...buckets.keys()].sort((a, b) => a - b);
    const total = buckets.get(Number.POSITIVE_INFINITY) ?? buckets.get(bounds[bounds.length - 1]) ?? 0;
    if (total <= 0) return null;
    const rank = quantile * total;
    let lowerBound = 0;
    let lowerCount = 0;
    for (const bound of bounds) {
        const count = buckets.get(bound) ?? 0;
        if (count >= rank) {
            if (bound === Number.POSITIVE_INFINITY) return lowerBound;
            const inBucket = count - lowerCount;
            return inBucket > 0 ? lowerBound + ((bound - lowerBound) * (rank - lowerCount)) / inBucket : bound;
        }
        lowerBound = bound;
        lowerCount = count;
    }
    return lowerBound;
}

function bucketsOf(totals: Map<string, number>) {
    const buckets = new Map<number, number>();
    for (const [metric, count] of totals) {
        if (!metric.startsWith(BUCKET_PREFIX)) continue;
        const bound = metric.slice(BUCKET_PREFIX.length);
        buckets.set(bound === "+Inf" ? Number.POSITIVE_INFINITY : Number(bound), count);
    }
    return buckets;
}

function trafficOf(totals: Map<string, number>, trafficRead: boolean) {
    if (!trafficRead) {
        return {
            requests: null,
            responses2xx: null,
            responses3xx: null,
            responses4xx: null,
            responses5xx: null,
            responseSecondsSum: null,
            responseP95Seconds: null,
            rateLimitedRequests: null,
            blockedRequests: null,
        };
    }
    const count = (metric: string) => Math.round(totals.get(metric) ?? 0);
    return {
        requests: count("requests"),
        responses2xx: count("2xx"),
        responses3xx: count("3xx"),
        responses4xx: count("4xx"),
        responses5xx: count("5xx"),
        responseSecondsSum: totals.get("responseSeconds") ?? 0,
        responseP95Seconds: histogramQuantile(bucketsOf(totals), 0.95),
        rateLimitedRequests: count("rateLimited"),
        blockedRequests: count("blocked"),
    };
}

/** A missing baseline at any entrance makes the total unknown, even if another entrance answered. */
function comparableTraffic(previous: RawSample, current: RawSample) {
    return (
        current.trafficRead &&
        [...current.proxies].every(([id, started]) => previous.proxies.has(id) || started >= previous.at) &&
        [...previous.proxies.keys()].every((id) => current.proxies.has(id))
    );
}

/**
 * A Server or App whose CPU time cannot be compared, such as one whose Agent did not answer, is left out rather than
 * drawn as idle.
 */
export function deriveUsage(previous: RawSample, current: RawSample): UsageSample {
    const { totals, containerCpu } = sumCounters(previous, current);
    const trafficRead = comparableTraffic(previous, current);
    const servers = new Map<string, ServerUsage>();
    for (const [name, gauges] of current.servers) {
        const own = totals.get(`server:${name}`);
        if (!own?.has("cpu")) continue;
        servers.set(name, {
            ...gauges,
            cpuCores: (own.get("cpu") ?? 0) / MICROSECONDS,
            networkInBytesPerSecond: own.get("rx") ?? 0,
            networkOutBytesPerSecond: own.get("tx") ?? 0,
        });
    }
    const apps = new Map<string, AppUsage>();
    for (const [appId, gauges] of current.apps) {
        const own = totals.get(`app:${appId}`);
        if (!own?.has("cpu")) continue;
        apps.set(appId, {
            cpuCores: (own.get("cpu") ?? 0) / MICROSECONDS,
            memoryBytes: gauges.memoryBytes,
            networkInBytesPerSecond: own.get("rx") ?? 0,
            networkOutBytesPerSecond: own.get("tx") ?? 0,
            replicas: gauges.replicas,
            restarts: Math.round(own.get("restarts") ?? 0),
            volumeUsedBytes: gauges.volumes.size > 0 ? [...gauges.volumes.values()].reduce((a, b) => a + b, 0) : null,
            ...trafficOf(own, trafficRead),
        });
    }
    return {
        at: current.at,
        intervalSeconds: (current.at - previous.at) / 1000,
        servers,
        apps,
        replicaCpuCores: containerCpu,
        volumeUsedBytes: new Map([...current.apps.values()].flatMap(({ volumes }) => [...volumes])),
    };
}

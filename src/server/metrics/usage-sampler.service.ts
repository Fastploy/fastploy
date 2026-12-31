import { setTimeout as delay } from "node:timers/promises";
import { mapConcurrent } from "@/shared/utils/concurrency.utils";
import dataAccess from "../adapters/db.client";
import runtimeClient from "../runtime/runtime-client";
import {
    deriveUsage,
    emptySample,
    type RawSample,
    readProxyStats,
    readReplicas,
    readServerStats,
    type SampledServer,
    type UsageSample,
} from "./usage-sample.utils";

const SERVER_CONCURRENCY = 4;
/** An Agent that does not answer in time is left out of the sample. */
const READ_TIMEOUT_MS = 10_000;
/** A previous sample older than this is too far apart to call the usage between them one interval. */
const MAX_SAMPLE_GAP_MS = 3 * 60_000;
/**
 * Agents read their figures when asked, so this bounds only how often a Compute is asked, however many people watch it.
 */
export const LIVE_SAMPLE_MS = 10_000;
const FIRST_LIVE_GAP_MS = 1_000;

type Consumer = "history" | "live" | "autoscale";
type Server = SampledServer & { id: string; proxy: boolean };

/**
 * Usage needs two samples to compare, so each consumer keeps its last sample per Compute: history every minute, live
 * every few seconds, the autoscaler every 15 seconds.
 */
class UsageSamplerService {
    /** A test may shorten it. */
    firstLiveGapMs = FIRST_LIVE_GAP_MS;
    private readonly previous: Record<Consumer, Map<string, RawSample>> = {
        history: new Map(),
        live: new Map(),
        autoscale: new Map(),
    };
    private readonly liveSamples = new Map<string, { at: number; usage: Promise<UsageSample | undefined> }>();
    private readonly trafficUnread = new Map<string, number>();
    private pruneAfter = 0;

    /** A removed Compute is never read again, so age out its counters while sampling the others. */
    private prune(now: number) {
        if (now < this.pruneAfter) return;
        this.pruneAfter = now + MAX_SAMPLE_GAP_MS;
        for (const samples of [...Object.values(this.previous), this.liveSamples])
            for (const [key, sample] of samples) if (now - sample.at > MAX_SAMPLE_GAP_MS) samples.delete(key);
        for (const [key, at] of this.trafficUnread) if (now - at > MAX_SAMPLE_GAP_MS) this.trafficUnread.delete(key);
    }

    /**
     * Undefined when there is nothing recent to compare or no Server answered: its usage is unknown then, never zero.
     */
    async sample(computeId: string, consumer: Consumer): Promise<UsageSample | undefined> {
        this.prune(Date.now());
        const current = await this.read(computeId, consumer !== "autoscale");
        const previous = this.comparable(computeId, consumer, current.at);
        this.previous[consumer].set(computeId, current);
        return previous && current.servers.size > 0 ? deriveUsage(previous, current) : undefined;
    }

    /** Read at most once per LIVE_SAMPLE_MS however many people watch it. */
    live(computeId: string): Promise<UsageSample | undefined> {
        const cached = this.liveSamples.get(computeId);
        if (cached && Date.now() - cached.at < LIVE_SAMPLE_MS) return cached.usage;
        const usage = this.sampleLive(computeId).catch((error) => {
            console.warn(`[Metrics] Live usage of Compute ${computeId} not read`, error);
            return undefined;
        });
        this.liveSamples.set(computeId, { at: Date.now(), usage });
        return usage;
    }

    /**
     * What each mounted Volume's filesystem uses now on these Computes, by its handle, as the App's usage counts it. A
     * Volume no running Replica mounts, or one on a Compute that cannot be read, is left out.
     */
    async volumeUsed(computeIds: string[]): Promise<Map<string, number>> {
        const samples = await Promise.all(computeIds.map((computeId) => this.live(computeId)));
        return new Map(samples.flatMap((sample) => [...(sample?.volumeUsedBytes ?? [])]));
    }

    /** The CPU each of the App's own Replicas uses now; a Replica the live sample could not compare is left out. */
    async liveReplicaCpu(computeId: string, appId: string): Promise<{ replicaId: string; cpuCores: number }[]> {
        const [usage, replicas] = await Promise.all([
            this.live(computeId),
            dataAccess.client.replica.findMany({
                where: { appId, role: "APP", phase: { notIn: ["LOST", "STOPPED"] } },
                select: { id: true },
            }),
        ]);
        if (!usage) return [];
        return replicas.flatMap(({ id }) => {
            const cpuCores = usage.replicaCpuCores.get(id);
            return cpuCores === undefined ? [] : [{ replicaId: id, cpuCores }];
        });
    }

    /**
     * Live watching compares with the history sample when this process keeps one. With nothing recent, as in a
     * process that samples no history, it reads the Compute twice a moment apart: the Agents' figures are current.
     */
    private async sampleLive(computeId: string) {
        if (!this.comparable(computeId, "live", Date.now())) {
            const first = await this.read(computeId);
            if (first.servers.size === 0) return undefined;
            this.previous.live.set(computeId, first);
            await delay(this.firstLiveGapMs);
        }
        return this.sample(computeId, "live");
    }

    private comparable(computeId: string, consumer: Consumer, at: number) {
        const previous = this.previous[consumer].get(computeId) ?? this.previous.history.get(computeId);
        return previous && at - previous.at <= MAX_SAMPLE_GAP_MS ? previous : undefined;
    }

    private async read(computeId: string, traffic = true): Promise<RawSample> {
        const sample = emptySample(Date.now());
        const [rows, replicas, apps] = await Promise.all([
            dataAccess.client.computeNode.findMany({
                where: { computeId, status: "ACTIVE" },
                select: { id: true, name: true, cpuMillis: true, memoryBytes: true, capabilities: true },
            }),
            dataAccess.client.replica.findMany({
                where: { server: { computeId }, phase: { notIn: ["LOST", "STOPPED"] } },
                select: {
                    id: true,
                    appId: true,
                    role: true,
                    desiredState: true,
                    ready: true,
                    restarts: true,
                    createdAt: true,
                },
            }),
            traffic
                ? dataAccess.client.app.findMany({ where: { environment: { computeId } }, select: { id: true } })
                : [],
        ]);
        const servers: Server[] = rows.map((row) => ({
            id: row.id,
            name: row.name,
            cpuCapacity: (row.cpuMillis ?? 0) / 1000,
            memoryCapacity: Number(row.memoryBytes ?? 0),
            proxy: row.capabilities.includes("proxy"),
        }));
        const appOfContainer = readReplicas(sample, replicas);
        await Promise.all([
            this.readServers(sample, servers, appOfContainer),
            traffic &&
                this.readTraffic(
                    computeId,
                    sample,
                    servers.filter(({ proxy }) => proxy),
                    new Set(apps.map(({ id }) => id)),
                ),
        ]);
        return sample;
    }

    private async readServers(sample: RawSample, servers: Server[], appOfContainer: ReadonlyMap<string, string>) {
        await mapConcurrent(servers, SERVER_CONCURRENCY, async (server) => {
            // A Server that does not answer, such as one that is down, is left out of this sample.
            const stats = await runtimeClient
                .serverStats(server.id, AbortSignal.timeout(READ_TIMEOUT_MS))
                .catch(() => undefined);
            if (stats) readServerStats(sample, server, stats, appOfContainer);
        });
    }

    /**
     * When one proxy cannot be read the sample has no request figures at all, since the others alone would undercount.
     */
    private async readTraffic(computeId: string, sample: RawSample, proxies: Server[], appIds: ReadonlySet<string>) {
        try {
            const read = await mapConcurrent(proxies, SERVER_CONCURRENCY, async ({ id }) => ({
                id,
                stats: await runtimeClient.proxyStats(id, AbortSignal.timeout(READ_TIMEOUT_MS)),
            }));
            for (const { id, stats } of read) readProxyStats(sample, id, stats, appIds);
            this.trafficUnread.delete(computeId);
        } catch (error) {
            // Logged once until it reads again, not every minute.
            const warned = this.trafficUnread.has(computeId);
            this.trafficUnread.set(computeId, sample.at);
            if (warned) return;
            console.warn(`[Metrics] Request counts of Compute ${computeId} not read`, error);
        }
    }
}

const usageSamplerService = new UsageSamplerService();
export default usageSamplerService;

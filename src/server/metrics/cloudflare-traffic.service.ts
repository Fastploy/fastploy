import { type CloudflareTraffic, METRIC_RANGES, type MetricRange } from "@/shared/model/metrics.model";
import cloudflareApiAdapter from "../adapters/cloudflare-api.adapter";
import cloudflareConnectionService, { CloudflareScopeMissingError } from "../connections/cloudflare-connection.service";
import { type ProxiedZone, proxiedZonesOf } from "../domains/cloudflare-proxied.utils";

/** Cloudflare's own dashboards refresh about this often; a page polling sooner reads the same answer. */
const TRAFFIC_TTL_MS = 60_000;
const LIMITS_TTL_MS = 60 * 60_000;

/** One time bucket per point, so a chart draws 60 to 720 points; the adaptive dataset groups by each of these. */
const TIME_DIMENSIONS: Record<MetricRange, string> = {
    live: "datetimeMinute",
    "1h": "datetimeMinute",
    "6h": "datetimeFiveMinutes",
    "24h": "datetimeFifteenMinutes",
    "7d": "datetimeHour",
    "30d": "datetimeHour",
};

/** Cache statuses Cloudflare counts as served from its cache. */
const CACHED = new Set(["hit", "stale", "updating", "revalidated"]);

/** Blocked or challenged; a solved or bypassed challenge let the visitor through. */
function mitigates(action: string) {
    return /block|challenge|close/i.test(action) && !/solved|bypass/i.test(action);
}

type Group<D> = { count: number; dimensions: D };
type ZoneAnswer<T> = { viewer: { zones: T[] } };
type Counted = { at: number; requests: number; cachedRequests: number };

const LIMITS_QUERY = `query ($zoneTag: string) {
  viewer { zones(filter: { zoneTag: $zoneTag }) {
    settings { httpRequestsAdaptiveGroups { maxDuration notOlderThan } }
  } }
}`;

const trafficQuery = (time: string) => `query ($zoneTag: string, $filter: filter) {
  viewer { zones(filter: { zoneTag: $zoneTag }) {
    groups: httpRequestsAdaptiveGroups(limit: 10000, filter: $filter) { count dimensions { at: ${time} cacheStatus } }
  } }
}`;

const SECURITY_QUERY = `query ($zoneTag: string, $filter: filter) {
  viewer { zones(filter: { zoneTag: $zoneTag }) {
    groups: httpRequestsAdaptiveGroups(limit: 100, filter: $filter) { count dimensions { securityAction } }
  } }
}`;

/**
 * Requests, cached requests, and blocked or challenged requests to an App's proxied hostnames, from Cloudflare's GraphQL
 * Analytics API. `httpRequestsAdaptiveGroups` is the dataset every plan, Free included, may filter by hostname; each
 * zone's plan decides how far back and how wide one query may read, which is asked once an hour.
 */
class CloudflareTrafficService {
    private readonly answers = new Map<string, { expiresAt: number; traffic: Promise<CloudflareTraffic> }>();
    private readonly limits = new Map<string, { expiresAt: number; spanMs: number | undefined }>();

    async forApp(appId: string, range: MetricRange, now = Date.now()): Promise<CloudflareTraffic> {
        const zones = await proxiedZonesOf(appId);
        if (zones.length === 0) return { state: "none" };
        const key = `${range} ${JSON.stringify(zones)}`;
        for (const [stale, answer] of this.answers) if (answer.expiresAt <= now) this.answers.delete(stale);
        const remembered = this.answers.get(key);
        if (remembered) return remembered.traffic;
        const traffic = this.read(zones, range, now);
        this.answers.set(key, { expiresAt: now + TRAFFIC_TTL_MS, traffic });
        return traffic;
    }

    private async read(zones: ProxiedZone[], range: MetricRange, now: number): Promise<CloudflareTraffic> {
        try {
            const read = await Promise.all(zones.map((zone) => this.readZone(zone, range, now)));
            return combine(zones, read);
        } catch (error) {
            if (error instanceof CloudflareScopeMissingError) return { state: "reconnect", message: error.message };
            const reason = error instanceof Error ? error.message : String(error);
            return { state: "error", message: `Cloudflare's analytics could not be read. ${reason}` };
        }
    }

    private async readZone(zone: ProxiedZone, range: MetricRange, now: number) {
        const token = await cloudflareConnectionService.scopedToken(zone.connectionId, "analytics.read");
        const spanMs = await this.span(token, zone.zoneId, now);
        const from = Math.max(now - METRIC_RANGES[range].ms, spanMs === undefined ? 0 : now - spanMs);
        const variables = {
            zoneTag: zone.zoneId,
            filter: {
                datetime_geq: new Date(from).toISOString(),
                datetime_lt: new Date(now).toISOString(),
                clientRequestHTTPHost_in: zone.hostnames,
                requestSource: "eyeball",
            },
        };
        const [traffic, mitigated] = await Promise.all([
            cloudflareApiAdapter.graphql<ZoneAnswer<{ groups: Group<{ at: string; cacheStatus: string }>[] }>>(
                token,
                trafficQuery(TIME_DIMENSIONS[range]),
                variables,
            ),
            // A dataset without the security dimension on this plan leaves the count out, not the chart.
            cloudflareApiAdapter
                .graphql<ZoneAnswer<{ groups: Group<{ securityAction: string }>[] }>>(token, SECURITY_QUERY, variables)
                .then((answer) =>
                    (answer.viewer.zones[0]?.groups ?? [])
                        .filter(({ dimensions }) => mitigates(dimensions.securityAction))
                        .reduce((total, { count }) => total + count, 0),
                )
                .catch(() => null),
        ]);
        return { from, points: points(traffic.viewer.zones[0]?.groups ?? []), mitigated };
    }

    /** How far back the zone's plan lets a query read, or undefined when Cloudflare would not say. */
    private async span(token: string, zoneId: string, now: number): Promise<number | undefined> {
        const known = this.limits.get(zoneId);
        if (known && known.expiresAt > now) return known.spanMs;
        const settings = await cloudflareApiAdapter
            .graphql<
                ZoneAnswer<{ settings: { httpRequestsAdaptiveGroups?: { maxDuration: number; notOlderThan: number } } }>
            >(token, LIMITS_QUERY, { zoneTag: zoneId })
            .then((answer) => answer.viewer.zones[0]?.settings.httpRequestsAdaptiveGroups)
            .catch(() => undefined);
        const spanMs = settings && Math.min(settings.maxDuration, settings.notOlderThan) * 1000;
        this.limits.set(zoneId, { expiresAt: now + LIMITS_TTL_MS, spanMs });
        return spanMs;
    }
}

function points(groups: Group<{ at: string; cacheStatus: string }>[]): Counted[] {
    const byTime = new Map<number, Counted>();
    for (const { count, dimensions } of groups) {
        const at = Date.parse(dimensions.at);
        const point = byTime.get(at) ?? { at, requests: 0, cachedRequests: 0 };
        point.requests += count;
        if (CACHED.has(dimensions.cacheStatus)) point.cachedRequests += count;
        byTime.set(at, point);
    }
    return [...byTime.values()];
}

/** Zones read side by side add up point by point; the range starts where every zone has data. */
function combine(
    zones: ProxiedZone[],
    read: { from: number; points: Counted[]; mitigated: number | null }[],
): CloudflareTraffic {
    const byTime = new Map<number, Counted>();
    for (const point of read.flatMap((zone) => zone.points)) {
        const total = byTime.get(point.at) ?? { at: point.at, requests: 0, cachedRequests: 0 };
        total.requests += point.requests;
        total.cachedRequests += point.cachedRequests;
        byTime.set(point.at, total);
    }
    const merged = [...byTime.values()].sort((a, b) => a.at - b.at);
    const mitigated = read.map((zone) => zone.mitigated);
    return {
        state: "ready",
        hostnames: zones.flatMap(({ hostnames }) => hostnames).sort(),
        from: Math.max(...read.map((zone) => zone.from)),
        requests: merged.reduce((total, point) => total + point.requests, 0),
        cachedRequests: merged.reduce((total, point) => total + point.cachedRequests, 0),
        mitigatedRequests: mitigated.some((count) => count === null)
            ? null
            : mitigated.reduce<number>((total, count) => total + (count ?? 0), 0),
        points: merged,
    };
}

const cloudflareTrafficService = new CloudflareTrafficService();
export default cloudflareTrafficService;

import { appContracts } from "@/shared/contracts/app";
import { formatNumber, formatPercent } from "@/shared/format/number";
import { type CloudflareTraffic, METRIC_RANGES, type MetricRange } from "@/shared/model/metrics.model";
import { ErrorBlock } from "@/web/components/custom/error-block";
import { MetricChartCard } from "@/web/components/custom/metric-chart-card";
import { useApiContext } from "@/web/lib/api/api-provider";
import { apiQuery } from "@/web/lib/api/api-queries";
import { plainFailure } from "@/web/lib/api/problem-ui";
import { useApiQuery } from "@/web/lib/api/use-api";
import { retryUnlessJustFailed, useShownRange } from "@/web/lib/hooks/use-shown-range";
import { ReconnectCloudflare } from "@/web/pages/settings/integrations/reconnect-cloudflare";

const SERIES = [
    { key: "cachedRequests", label: "Cached", color: "var(--success)" },
    { key: "uncachedRequests", label: "Not cached", color: "var(--chart-2)" },
];
const HOUR = 60 * 60_000;
const UNASKED = plainFailure("Fastploy couldn't ask Cloudflare just now.");

/**
 * What Cloudflare saw of the App's proxied hostnames over the range. Nothing shows until the answer says the App has
 * one, so an App without proxied hostnames never flashes an empty card.
 */
export function CloudflareTrafficCard({ appId, range: picked }: { appId: string; range: MetricRange }) {
    const { client } = useApiContext();
    const params = { appId };
    const { range, loading } = useShownRange(picked, (next) => [
        apiQuery(client, appContracts.getAppCloudflareTraffic, { params, query: { range: next } }),
    ]);
    const traffic = useApiQuery(
        appContracts.getAppCloudflareTraffic,
        { params, query: { range } },
        { retryOnMount: retryUnlessJustFailed },
    );
    const answer = traffic.data;
    if (traffic.isLoadingError)
        return (
            <TrafficNote>
                <ErrorBlock presentation={UNASKED} onRetry={traffic.refetch} />
            </TrafficNote>
        );
    if (!answer || answer.state === "none") return null;
    if (answer.state === "reconnect")
        return (
            <TrafficNote>
                <ReconnectCloudflare scopes={["analytics.read"]} message={answer.message} />
            </TrafficNote>
        );
    if (answer.state === "error") return <TrafficNote>{answer.message}</TrafficNote>;
    return <TrafficChart traffic={answer} range={range} loading={loading} now={traffic.dataUpdatedAt || Date.now()} />;
}

function TrafficNote({ children }: { children: React.ReactNode }) {
    return (
        <section className="sp-section min-w-0" aria-label="Cloudflare traffic">
            <div className="sp-heading">
                <h3>Cloudflare traffic</h3>
            </div>
            <div className="text-copy-13 text-muted-foreground">{children}</div>
        </section>
    );
}

function TrafficChart({
    traffic,
    range,
    loading,
    now,
}: {
    traffic: Extract<CloudflareTraffic, { state: "ready" }>;
    range: MetricRange;
    loading: boolean;
    now: number;
}) {
    const points = traffic.points.map(({ at, requests, cachedRequests }) => ({
        at,
        cachedRequests,
        uncachedRequests: requests - cachedRequests,
    }));
    return (
        <MetricChartCard
            title="Cloudflare traffic"
            range={range}
            loading={loading}
            now={now}
            points={points}
            headline={`${formatNumber(traffic.requests)} requests`}
            detail={trafficDetail(traffic, range, now)}
            series={SERIES}
            kind="stacked-bar"
            format={(value) => formatNumber(Math.round(value))}
            emptyText="Cloudflare saw no requests to these hostnames in this range."
            height={120}
        />
    );
}

/** The cached share, what Cloudflare blocked or challenged, and how much of the range the zone's plan covers. */
function trafficDetail(traffic: Extract<CloudflareTraffic, { state: "ready" }>, range: MetricRange, now: number) {
    const parts = [
        traffic.requests > 0
            ? `${formatPercent((traffic.cachedRequests / traffic.requests) * 100)} from Cloudflare's cache`
            : "Nothing cached",
    ];
    if (traffic.mitigatedRequests !== null)
        parts.push(`${formatNumber(traffic.mitigatedRequests)} blocked or challenged`);
    const coveredHours = Math.round((now - traffic.from) / HOUR);
    if (now - traffic.from < METRIC_RANGES[range].ms - HOUR)
        parts.push(
            `last ${coveredHours} ${coveredHours === 1 ? "hour" : "hours"}, as far back as the zone's plan reads`,
        );
    return `${parts.join(" · ")}. ${traffic.hostnames.join(", ")}`;
}

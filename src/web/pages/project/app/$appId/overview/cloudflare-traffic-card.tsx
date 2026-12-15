import { appContracts } from "@/shared/contracts/app";
import { formatNumber } from "@/shared/format/number";
import { type CloudflareTraffic, METRIC_RANGES, type MetricRange } from "@/shared/model/metrics.model";
import { MetricChartCard } from "@/web/components/custom/metric-chart-card";
import { Card, CardContent, CardTitle } from "@/web/components/ui/card";
import { useApiQuery } from "@/web/lib/api/use-api";
import { ReconnectCloudflare } from "@/web/pages/settings/integrations/reconnect-cloudflare";

const SERIES = [
    { key: "cachedRequests", label: "Cached", color: "hsl(var(--success))" },
    { key: "uncachedRequests", label: "Not cached", color: "hsl(var(--chart-2))" },
];
const HOUR = 60 * 60_000;

/**
 * What Cloudflare saw of the App's proxied hostnames over the range. Nothing shows until the answer says the App has
 * one, so an App without proxied hostnames never flashes an empty card.
 */
export function CloudflareTrafficCard({ appId, range }: { appId: string; range: MetricRange }) {
    const traffic = useApiQuery(appContracts.getAppCloudflareTraffic, { params: { appId }, query: { range } });
    const answer = traffic.data;
    if (traffic.isError)
        return <TrafficNote>Fastploy could not ask Cloudflare just now. Reload to try again.</TrafficNote>;
    if (!answer || answer.state === "none") return null;
    if (answer.state === "reconnect")
        return (
            <TrafficNote>
                <ReconnectCloudflare scopes={["analytics.read"]} message={answer.message} />
            </TrafficNote>
        );
    if (answer.state === "error") return <TrafficNote>{answer.message}</TrafficNote>;
    return <TrafficChart traffic={answer} range={range} now={traffic.dataUpdatedAt || Date.now()} />;
}

function TrafficNote({ children }: { children: React.ReactNode }) {
    return (
        <Card className="min-w-0">
            <CardContent className="space-y-3 pt-6">
                <CardTitle variant="muted">Cloudflare traffic</CardTitle>
                <div className="text-copy-13 text-muted-foreground">{children}</div>
            </CardContent>
        </Card>
    );
}

function TrafficChart({
    traffic,
    range,
    now,
}: {
    traffic: Extract<CloudflareTraffic, { state: "ready" }>;
    range: MetricRange;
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
            now={now}
            points={points}
            headline={`${formatNumber(traffic.requests)} requests`}
            detail={trafficDetail(traffic, range, now)}
            series={SERIES}
            kind="stacked-bar"
            format={(value) => formatNumber(Math.round(value))}
            emptyText="Cloudflare saw no requests to these hostnames in this range."
        />
    );
}

/** The cached share, what Cloudflare blocked or challenged, and how much of the range the zone's plan covers. */
function trafficDetail(traffic: Extract<CloudflareTraffic, { state: "ready" }>, range: MetricRange, now: number) {
    const parts = [
        traffic.requests > 0
            ? `${Math.round((traffic.cachedRequests / traffic.requests) * 100)}% from Cloudflare's cache`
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

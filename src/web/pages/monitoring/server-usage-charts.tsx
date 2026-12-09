import { formatMetricBytes, formatMetricCores, formatMetricPercent, formatMetricRate } from "@/shared/format/number";
import type { MetricRange } from "@/shared/model/metrics.model";
import { MetricChartCard } from "@/web/components/custom/metric-chart-card";
import { useServerMetricSeries } from "@/web/lib/hooks/use-metric-series";
import { percentOf, serverChartRows } from "./server-usage.utils";
import { RefreshNote } from "./use-monitoring-refresh";

const CPU = "hsl(var(--chart-2))";
const NETWORK_IN = "hsl(var(--chart-2))";
const NETWORK_OUT = "hsl(var(--chart-1))";

/**
 * CPU, memory, network and disk over the range: one Server's when `serverName` is given, otherwise every Server of
 * the selected Compute, or of every Compute, summed. Render with `key={range}`.
 */
export default function ServerUsageCharts({
    range,
    computeId,
    serverName,
}: {
    range: MetricRange;
    computeId?: string;
    serverName?: string;
}) {
    const { series, stale, now } = useServerMetricSeries(range, computeId, serverName);
    const rows = series && serverChartRows(series.points);
    const latest = series?.points.at(-1);
    const shared = { range, now, points: rows };
    return (
        <div className="@container space-y-2">
            <RefreshNote stale={stale} />
            <div className="grid gap-4 @3xl:grid-cols-2">
                <MetricChartCard
                    {...shared}
                    title="CPU"
                    headline={latest && formatMetricPercent(percentOf(latest.cpuCores, latest.cpuCapacity))}
                    detail={
                        latest && `${Number(latest.cpuCores.toFixed(2))} of ${formatMetricCores(latest.cpuCapacity)}`
                    }
                    series={[{ key: "cpu", label: "CPU", color: CPU }]}
                    format={formatMetricPercent}
                    maxValue={100}
                />
                <MetricChartCard
                    {...shared}
                    title="Memory"
                    headline={latest && formatMetricPercent(percentOf(latest.memoryBytes, latest.memoryCapacity))}
                    detail={
                        latest &&
                        `${formatMetricBytes(latest.memoryBytes)} of ${formatMetricBytes(latest.memoryCapacity)}`
                    }
                    series={[{ key: "memory", label: "Memory", color: CPU }]}
                    format={formatMetricPercent}
                    maxValue={100}
                />
                <MetricChartCard
                    {...shared}
                    title="Network"
                    headline={latest && `${formatMetricRate(latest.networkInBytesPerSecond)} in`}
                    detail={latest && `${formatMetricRate(latest.networkOutBytesPerSecond)} out`}
                    series={[
                        { key: "networkIn", label: "In", color: NETWORK_IN },
                        { key: "networkOut", label: "Out", color: NETWORK_OUT },
                    ]}
                    format={formatMetricRate}
                    bytes
                />
                <MetricChartCard
                    {...shared}
                    title="Disk"
                    headline={latest && formatMetricPercent(percentOf(latest.diskUsedBytes, latest.diskCapacity))}
                    detail={
                        latest &&
                        `${formatMetricBytes(latest.diskUsedBytes)} of ${formatMetricBytes(latest.diskCapacity)}`
                    }
                    series={[{ key: "disk", label: "Disk", color: CPU }]}
                    format={formatMetricPercent}
                    maxValue={100}
                />
            </div>
        </div>
    );
}

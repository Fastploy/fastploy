import {
    BYTES_PER_MEGABYTE,
    formatBytes,
    formatCores,
    formatMegabytes,
    formatPercent,
    formatPerSecond,
} from "@/shared/format/number";
import type { AppExtendedModel } from "@/shared/model/app-extended.model";
import type { AppAlertLevels, AppMetricPoint } from "@/shared/model/metrics.model";
import { niceCeiling } from "@/web/lib/utils/metric-chart.utils";

/** One colour per measure, from the series palette: never the warn, danger or deploy hues. */
const COLORS = {
    cpu: "var(--chart-1)",
    memory: "var(--chart-4)",
    requests: "var(--chart-3)",
    errors: "var(--chart-2)",
};

/** A point with the shares the charts draw: CPU of its limit and requests failing with 5xx. */
export type UsagePoint = AppMetricPoint & { cpuPercent: number | null; errorPercent: number | null };

/** One tile of the Usage strip and the chart it opens. */
export type UsageMeasure = {
    id: string;
    label: string;
    /** The number now and its unit, which the tile sets smaller: "18" and "%". */
    value?: string;
    unit?: string;
    /** A line under the value, such as what a database may use. */
    context?: string;
    series: { key: string; label: string; color: string }[];
    format: (value: number) => string;
    bytes?: boolean;
    maxValue?: number;
    threshold?: { value: number; label: string };
    emptyText?: string;
};

/** "312 MB" as "312" and "MB", "42/s" as "42" and "/s", "18%" as "18" and "%". */
export function splitUnit(text: string | undefined): { value?: string; unit?: string } {
    if (text === undefined) return {};
    const match = /^([<\d.,]+[KMB]?)\s*(.*)$/.exec(text);
    return match ? { value: match[1], unit: match[2] || undefined } : { value: text };
}

/** Usage is every Replica's together and each Replica has the limit, as the usage Alerts judge it. */
const replicasOf = (point: { replicas: number } | undefined) => Math.max(1, point?.replicas ?? 0);

export function usagePoints(points: AppMetricPoint[], app: AppExtendedModel): UsagePoint[] {
    const cpuLimit = app.cpuLimit ? app.cpuLimit / 1000 : undefined;
    return points.map((point) => ({
        ...point,
        cpuPercent: cpuLimit ? (point.cpuCores / (cpuLimit * replicasOf(point))) * 100 : null,
        errorPercent:
            point.requestsPerSecond === null || point.responses5xxPerSecond === null
                ? null
                : point.requestsPerSecond > 0
                  ? (point.responses5xxPerSecond / point.requestsPerSecond) * 100
                  : 0,
    }));
}

const alertLabel = (percent: number) => `Alert at ${formatPercent(percent)}`;

function cpuMeasure(app: AppExtendedModel, latest: UsagePoint | undefined, level: number | null): UsageMeasure {
    const limit = app.cpuLimit ? app.cpuLimit / 1000 : undefined;
    const context = app.appType !== "APP" && limit ? `of ${formatCores(limit)}` : undefined;
    if (!limit)
        return {
            id: "cpu",
            label: "CPU",
            ...splitUnit(latest && formatCores(latest.cpuCores)),
            series: [{ key: "cpuCores", label: "CPU", color: COLORS.cpu }],
            format: formatCores,
        };
    return {
        id: "cpu",
        label: "CPU",
        ...splitUnit(latest?.cpuPercent == null ? undefined : formatPercent(latest.cpuPercent)),
        context,
        series: [{ key: "cpuPercent", label: "CPU", color: COLORS.cpu }],
        format: formatPercent,
        maxValue: 100,
        threshold: level === null ? undefined : { value: level, label: alertLabel(level) },
    };
}

function memoryMeasure(app: AppExtendedModel, latest: UsagePoint | undefined, level: number | null): UsageMeasure {
    const limit = app.memoryLimit ? app.memoryLimit * BYTES_PER_MEGABYTE : undefined;
    // The axis ends at what every Replica may use together, so the level sits where the Alert opens.
    const top = limit ? limit * replicasOf(latest) : undefined;
    return {
        id: "memory",
        label: "Memory",
        ...splitUnit(latest && formatBytes(latest.memoryBytes)),
        context: app.appType !== "APP" && limit ? `of ${formatBytes(limit)}` : undefined,
        series: [{ key: "memoryBytes", label: "Memory", color: COLORS.memory }],
        format: formatBytes,
        bytes: true,
        maxValue: top,
        threshold: top && level !== null ? { value: (top * level) / 100, label: alertLabel(level) } : undefined,
    };
}

function trafficMeasures(
    points: UsagePoint[] | undefined,
    latest: UsagePoint | undefined,
    level: number | null,
): UsageMeasure[] {
    const highest = Math.max(0, ...(points ?? []).map(({ errorPercent }) => errorPercent ?? 0));
    return [
        {
            id: "requests",
            label: "Requests",
            ...splitUnit(latest?.requestsPerSecond == null ? undefined : formatPerSecond(latest.requestsPerSecond)),
            series: [{ key: "requestsPerSecond", label: "Requests", color: COLORS.requests }],
            format: formatPerSecond,
            emptyText: "No requests measured yet. Requests show for Apps people reach through a domain.",
        },
        {
            id: "errors",
            label: "5xx",
            ...splitUnit(latest?.errorPercent == null ? undefined : formatPercent(latest.errorPercent)),
            series: [{ key: "errorPercent", label: "5xx", color: COLORS.errors }],
            format: formatPercent,
            // Just above the level, so it always shows, and above the worst minute of the range.
            maxValue: level === null ? undefined : niceCeiling(Math.max(highest * 1.05, level * 1.15)),
            threshold: level === null ? undefined : { value: level, label: alertLabel(level) },
            emptyText: "No requests measured yet.",
        },
    ];
}

/** What a database's Volumes use, beside their size and name. */
function volumeMeasure(app: AppExtendedModel, latest: UsagePoint | undefined): UsageMeasure {
    const size = app.appVolumes.reduce((total, volume) => total + volume.size, 0);
    const name = app.appVolumes.length === 1 ? app.appVolumes[0].stackVolumeName : undefined;
    return {
        id: "volume",
        label: "Volume",
        ...splitUnit(latest?.volumeUsedBytes == null ? undefined : formatBytes(latest.volumeUsedBytes)),
        context: [`of ${formatMegabytes(size)}`, name].filter(Boolean).join(" · "),
        series: [{ key: "volumeUsedBytes", label: "Volume used", color: COLORS.requests }],
        format: formatBytes,
        bytes: true,
        maxValue: size * BYTES_PER_MEGABYTE,
    };
}

/**
 * The strip in the design's order: an App's CPU, memory, requests a second and the share failing with 5xx; a
 * database's CPU, memory and Volume.
 */
export function usageMeasures(
    app: AppExtendedModel,
    points: UsagePoint[] | undefined,
    levels: AppAlertLevels | undefined,
): UsageMeasure[] {
    const latest = points?.at(-1);
    const resources = [
        cpuMeasure(app, latest, levels?.cpuPercent ?? null),
        memoryMeasure(app, latest, levels?.memoryPercent ?? null),
    ];
    if (app.appType === "APP")
        return [...resources, ...trafficMeasures(points, latest, levels?.serverErrorsPercent ?? null)];
    return app.appVolumes.length > 0 ? [...resources, volumeMeasure(app, latest)] : resources;
}

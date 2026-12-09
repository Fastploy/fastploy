import {
    formatMetricBytes,
    formatMetricCores,
    formatMetricPercent,
    formatNumber,
    formatResponseTime,
} from "@/shared/format/number";
import type { AppMetricsSummary, MetricFinding } from "@/shared/model/app-metrics-api.model";
import type { AppMetricPoint } from "@/shared/model/metrics.model";

/** Cores and bytes. */
export type ReplicaLimits = { cpuCores: number | null; memoryBytes: number | null };

/** The Organization's usage Alert levels, so the CLI and the Alerts agree. */
export type FindingLevels = {
    cpuPercent: number;
    memoryPercent: number;
    serverErrorPercent: number;
    p95Seconds: number;
    minRequests: number;
};

function average(values: number[]) {
    return values.length ? values.reduce((total, value) => total + value, 0) / values.length : null;
}

function highest(values: number[]) {
    return values.length ? Math.max(...values) : null;
}

function percentOf(value: number | null, limit: number | null) {
    return value === null || !limit ? null : (value / limit) * 100;
}

/** Usage is summed over the Replicas, and each Replica has the limit: compare one Replica's share. */
function perReplica(value: number, replicas: number) {
    return value / Math.max(1, replicas);
}

function usage(
    points: AppMetricPoint[],
    limit: number | null,
    pick: (point: AppMetricPoint) => number,
    pickMax: (point: AppMetricPoint) => number,
) {
    return {
        now: points.length ? pick(points[points.length - 1]) : null,
        avg: average(points.map(pick)),
        peak: highest(points.map(pickMax)),
        avgPercentOfLimit: percentOf(average(points.map((point) => perReplica(pick(point), point.replicas))), limit),
        peakPercentOfLimit: percentOf(
            highest(points.map((point) => perReplica(pickMax(point), point.replicas))),
            limit,
        ),
    };
}

/** Requests over the stretch, from points that measured them; per-point rates times the time each covers. */
function traffic(points: AppMetricPoint[], stepSeconds: number): AppMetricsSummary["requests"] {
    const measured = points.filter((point) => point.requestsPerSecond !== null);
    if (!measured.length) return null;
    const count = (pick: (point: AppMetricPoint) => number | null) =>
        measured.reduce((total, point) => total + (pick(point) ?? 0) * stepSeconds, 0);
    const total = count((point) => point.requestsPerSecond);
    const share = (pick: (point: AppMetricPoint) => number | null) => (total ? (count(pick) / total) * 100 : 0);
    return {
        total: Math.round(total),
        perMinute: (total / (measured.length * stepSeconds)) * 60,
        serverErrorPercent: share((point) => point.responses5xxPerSecond),
        clientErrorPercent: share((point) => point.responses4xxPerSecond),
        responseAvgSeconds: weighted(measured, (point) => point.responseAvgSeconds),
        responseP95Seconds: weighted(measured, (point) => point.responseP95Seconds),
        responseP95MaxSeconds: highest(measured.flatMap((point) => point.responseP95Seconds ?? [])),
        rateLimited: Math.round(count((point) => point.rateLimitedPerSecond)),
        blocked: Math.round(count((point) => point.blockedPerSecond)),
    };
}

/** Weighted by requests per point, so a quiet minute does not count as a busy one. */
function weighted(points: AppMetricPoint[], pick: (point: AppMetricPoint) => number | null) {
    const timed = points.filter((point) => pick(point) !== null && point.requestsPerSecond);
    const weight = timed.reduce((total, point) => total + (point.requestsPerSecond ?? 0), 0);
    if (!weight) return null;
    return timed.reduce((total, point) => total + (pick(point) ?? 0) * (point.requestsPerSecond ?? 0), 0) / weight;
}

export function summarize(
    points: AppMetricPoint[],
    stepSeconds: number,
    expectedPoints: number,
    limits: ReplicaLimits,
): AppMetricsSummary {
    const cpu = usage(
        points,
        limits.cpuCores,
        (point) => point.cpuCores,
        (point) => point.cpuCoresMax,
    );
    const memory = usage(
        points,
        limits.memoryBytes,
        (point) => point.memoryBytes,
        (point) => point.memoryBytesMax,
    );
    const replicas = points.map((point) => point.replicas);
    return {
        points: points.length,
        expectedPoints,
        cpu: {
            nowCores: cpu.now,
            avgCores: cpu.avg,
            peakCores: cpu.peak,
            avgPercentOfLimit: cpu.avgPercentOfLimit,
            peakPercentOfLimit: cpu.peakPercentOfLimit,
        },
        memory: {
            nowBytes: memory.now,
            avgBytes: memory.avg,
            peakBytes: memory.peak,
            avgPercentOfLimit: memory.avgPercentOfLimit,
            peakPercentOfLimit: memory.peakPercentOfLimit,
        },
        network: {
            inAvgBytesPerSecond: average(points.map((point) => point.networkInBytesPerSecond)),
            outAvgBytesPerSecond: average(points.map((point) => point.networkOutBytesPerSecond)),
        },
        replicas: {
            now: replicas.at(-1) ?? null,
            min: replicas.length ? Math.min(...replicas) : null,
            max: highest(replicas),
            minutesWithoutReady: Math.round((replicas.filter((count) => count === 0).length * stepSeconds) / 60),
        },
        restarts: Math.round(points.reduce((total, point) => total + point.restarts, 0)),
        requests: traffic(points, stepSeconds),
        volumeUsedBytes: points.at(-1)?.volumeUsedBytes ?? null,
    };
}

const plural = (count: number, word: string) => `${formatNumber(count)} ${word}${count === 1 ? "" : "s"}`;

function memoryFinding({ memory }: AppMetricsSummary, limits: ReplicaLimits, levels: FindingLevels): MetricFinding[] {
    const peak = memory.peakPercentOfLimit;
    if (peak === null || peak < levels.memoryPercent) return [];
    return [
        {
            kind: "memory",
            level: "warn",
            message: `Memory peaked at ${formatMetricPercent(peak)} of its ${formatMetricBytes(limits.memoryBytes ?? 0)} limit per Replica, and averaged ${formatMetricPercent(memory.avgPercentOfLimit ?? 0)}. A Replica that reaches the limit is stopped and restarted: raise resources.memoryLimit, or find what keeps growing.`,
        },
    ];
}

function cpuFinding({ cpu }: AppMetricsSummary, limits: ReplicaLimits, levels: FindingLevels): MetricFinding[] {
    const limit = formatMetricCores(limits.cpuCores ?? 0);
    if ((cpu.avgPercentOfLimit ?? 0) >= levels.cpuPercent)
        return [
            {
                kind: "cpu",
                level: "warn",
                message: `CPU averaged ${formatMetricPercent(cpu.avgPercentOfLimit ?? 0)} of its ${limit} limit per Replica, so requests wait for CPU. Raise resources.cpuLimit or add Replicas.`,
            },
        ];
    if ((cpu.peakPercentOfLimit ?? 0) >= levels.cpuPercent)
        return [
            {
                kind: "cpu",
                level: "info",
                message: `CPU reached ${formatMetricPercent(cpu.peakPercentOfLimit ?? 0)} of its ${limit} limit per Replica at its busiest, and averaged ${formatMetricPercent(cpu.avgPercentOfLimit ?? 0)}.`,
            },
        ];
    return [];
}

function replicaFindings({ restarts, replicas }: AppMetricsSummary, wantedReplicas: number): MetricFinding[] {
    return [
        ...(restarts > 0
            ? [
                  {
                      kind: "restarts" as const,
                      level: "warn" as const,
                      message: `${plural(restarts, "restart")} in this range. The logs before each say why; memory at its limit and a failing health check are the usual causes.`,
                  },
              ]
            : []),
        ...(wantedReplicas > 0 && replicas.minutesWithoutReady > 0
            ? [
                  {
                      kind: "replicas" as const,
                      level: "warn" as const,
                      message: `No Replica was ready for about ${plural(replicas.minutesWithoutReady, "minute")}, so the App did not answer then.`,
                  },
              ]
            : []),
    ];
}

function trafficFindings({ requests }: AppMetricsSummary, levels: FindingLevels): MetricFinding[] {
    if (!requests || requests.total < levels.minRequests) return [];
    const findings: MetricFinding[] = [];
    if (requests.serverErrorPercent >= levels.serverErrorPercent)
        findings.push({
            kind: "errors",
            level: "warn",
            message: `${formatMetricPercent(requests.serverErrorPercent)} of its ${plural(requests.total, "request")} failed with a 5xx error. Its logs say why.`,
        });
    if ((requests.responseP95Seconds ?? 0) >= levels.p95Seconds)
        findings.push({
            kind: "latency",
            level: "warn",
            message: `95% of requests took up to ${formatResponseTime(requests.responseP95Seconds ?? 0)}, and up to ${formatResponseTime(requests.responseP95MaxSeconds ?? 0)} at the slowest. Check CPU and memory, and the services and databases it calls.`,
        });
    return findings;
}

function coverageFinding({ points, expectedPoints }: AppMetricsSummary): MetricFinding[] {
    if (points === 0)
        return [
            {
                kind: "coverage",
                level: "info",
                message:
                    "No usage was recorded in this range: the App did not run, or Fastploy could not reach its Compute.",
            },
        ];
    if (expectedPoints < 4 || points >= expectedPoints * 0.8) return [];
    return [
        {
            kind: "coverage",
            level: "info",
            message: `Usage was recorded for ${points} of ${expectedPoints} points: the App is newer than the range, or Fastploy could not reach its Compute at the other times.`,
        },
    ];
}

export function findings(
    summary: AppMetricsSummary,
    limits: ReplicaLimits,
    levels: FindingLevels,
    wantedReplicas: number,
): MetricFinding[] {
    return [
        ...memoryFinding(summary, limits, levels),
        ...cpuFinding(summary, limits, levels),
        ...replicaFindings(summary, wantedReplicas),
        ...trafficFindings(summary, levels),
        ...coverageFinding(summary),
    ];
}

type Change = { what: string; from: number; to: number; format: (value: number) => string; worse: boolean };

function responseChange(before: AppMetricsSummary, after: AppMetricsSummary, levels: FindingLevels): Change[] {
    const enough = Math.min(before.requests?.total ?? 0, after.requests?.total ?? 0) >= levels.minRequests;
    const from = before.requests?.responseP95Seconds ?? null;
    const to = after.requests?.responseP95Seconds ?? null;
    return enough && from !== null && to !== null ? p95Change(from, to) : [];
}

/** Half again as slow, or a third faster, and by at least 50 ms: smaller moves are noise. */
function p95Change(from: number, to: number): Change[] {
    const what = "the 95th percentile response time";
    if (Math.abs(to - from) < 0.05) return [];
    if (to >= from * 1.5) return [{ what, from, to, format: formatResponseTime, worse: true }];
    if (to <= from / 1.5) return [{ what, from, to, format: formatResponseTime, worse: false }];
    return [];
}

function errorChange(before: AppMetricsSummary, after: AppMetricsSummary, levels: FindingLevels): Change[] {
    if (!before.requests || !after.requests || after.requests.total < levels.minRequests) return [];
    const from = before.requests.serverErrorPercent;
    const to = after.requests.serverErrorPercent;
    if (Math.abs(to - from) < 1) return [];
    return [
        { what: "the share of requests failing with 5xx", from, to, format: formatMetricPercent, worse: to > from },
    ];
}

/** Whether a measure grew by a factor and by at least an amount: smaller moves are noise. */
function grew(from: number | null, to: number | null, factor: number, least: number) {
    return from !== null && to !== null && to >= from * factor && to - from >= least;
}

function resourceChanges(before: AppMetricsSummary, after: AppMetricsSummary): Change[] {
    const changes: Change[] = [];
    const memory = { from: before.memory.avgBytes ?? 0, to: after.memory.avgBytes ?? 0 };
    const cpu = { from: before.cpu.avgCores ?? 0, to: after.cpu.avgCores ?? 0 };
    // A third more memory and at least 32 MB more; half again as much CPU and at least 0.05 cores more.
    if (grew(before.memory.avgBytes, after.memory.avgBytes, 1.3, 32 * 1024 ** 2))
        changes.push({ what: "average memory", ...memory, format: formatMetricBytes, worse: true });
    if (grew(before.cpu.avgCores, after.cpu.avgCores, 1.5, 0.05))
        changes.push({ what: "average CPU", ...cpu, format: formatMetricCores, worse: true });
    if (after.restarts > before.restarts)
        changes.push({ what: "restarts", from: before.restarts, to: after.restarts, format: String, worse: true });
    return changes;
}

/** Each change only past a margin noise does not reach. Says so when nothing changed, which is an answer too. */
export function deploymentChanges(
    before: AppMetricsSummary,
    after: AppMetricsSummary,
    label: string,
    levels: FindingLevels,
): MetricFinding[] {
    if (!before.points || !after.points)
        return [
            {
                kind: "deployment",
                level: "info",
                message: `There is not enough usage on both sides of ${label} to compare.`,
            },
        ];
    const changes = [
        ...responseChange(before, after, levels),
        ...errorChange(before, after, levels),
        ...resourceChanges(before, after),
    ];
    if (!changes.length)
        return [
            {
                kind: "deployment",
                level: "info",
                message: `No clear change after ${label}: response times, failing requests, CPU, memory and restarts stayed about the same.`,
            },
        ];
    return changes.map(({ what, from, to, format, worse }) => ({
        kind: "deployment",
        level: worse ? "warn" : "info",
        message: `After ${label}, ${what} went from ${format(from)} to ${format(to)}.`,
    }));
}

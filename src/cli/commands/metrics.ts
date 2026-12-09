import { v1Contracts } from "@/shared/contracts/v1";
import {
    formatMetricBytes,
    formatMetricCores,
    formatMetricPercent,
    formatMetricRate,
    formatNumber,
    formatRequestRate,
    formatResponseTime,
} from "@/shared/format/number";
import type { AppMetricsResponse, AppMetricsSummary, MetricDeployment } from "@/shared/model/app-metrics-api.model";
import { isMetricRange, METRIC_RANGE_KEYS } from "@/shared/model/metrics.model";
import type { Api } from "../api";
import { type Command, flag, type Input, text } from "../command";
import { CliError } from "../errors";
import { environmentFlag } from "../workspace";
import { ENVIRONMENT_OPTION, linkedService } from "./logs";
import { named } from "./service";

/** A time in UTC, to the minute: 2026-10-23 14:02 UTC. */
function utc(at: Date) {
    return `${at.toISOString().slice(0, 16).replace("T", " ")} UTC`;
}

function orDash<T>(value: T | null, format: (value: T) => string) {
    return value === null ? "–" : format(value);
}

function ofLimit(percent: number | null, limit: number | null, format: (value: number) => string) {
    return percent === null || limit === null
        ? ""
        : ` (${formatMetricPercent(percent)} of ${format(limit)} per Replica)`;
}

/** Coarser points average them, so 1.5 can show. */
function replicaText({ now, min, max }: AppMetricsSummary["replicas"]) {
    const count = (value: number | null) => orDash(value, (known) => String(Number(known.toFixed(1))));
    return min === max ? `${count(now)} ready` : `${count(now)} ready now, ${count(min)} to ${count(max)} in the range`;
}

function summaryLines(
    { cpu, memory, network, replicas, restarts, requests, volumeUsedBytes }: AppMetricsSummary,
    limits: AppMetricsResponse["limits"],
) {
    const lines = [
        `CPU        now ${orDash(cpu.nowCores, formatMetricCores)} · avg ${orDash(cpu.avgCores, formatMetricCores)} · peak ${orDash(cpu.peakCores, formatMetricCores)}${ofLimit(cpu.peakPercentOfLimit, limits.cpuCores, formatMetricCores)}`,
        `Memory     now ${orDash(memory.nowBytes, formatMetricBytes)} · avg ${orDash(memory.avgBytes, formatMetricBytes)} · peak ${orDash(memory.peakBytes, formatMetricBytes)}${ofLimit(memory.peakPercentOfLimit, limits.memoryBytes, formatMetricBytes)}`,
        `Network    in ${orDash(network.inAvgBytesPerSecond, formatMetricRate)} · out ${orDash(network.outAvgBytesPerSecond, formatMetricRate)} on average`,
        `Replicas   ${replicaText(replicas)} · ${restarts} ${restarts === 1 ? "restart" : "restarts"}`,
    ];
    if (requests?.total === 0) lines.push("Requests   none in the range");
    else if (requests)
        lines.push(
            `Requests   ${formatRequestRate(requests.perMinute / 60)} · ${formatNumber(requests.total)} in all · ${formatMetricPercent(requests.serverErrorPercent)} 5xx · ${formatMetricPercent(requests.clientErrorPercent)} 4xx`,
            `Responses  95th percentile ${orDash(requests.responseP95Seconds, formatResponseTime)} (slowest ${orDash(requests.responseP95MaxSeconds, formatResponseTime)}) · average ${orDash(requests.responseAvgSeconds, formatResponseTime)}`,
        );
    lines.push(...refusedLine(requests));
    if (volumeUsedBytes !== null) lines.push(`Volume     ${formatMetricBytes(volumeUsedBytes)} used`);
    return lines;
}

/** `Requests` leaves these out; nothing when there were none. */
function refusedLine(requests: AppMetricsSummary["requests"]): string[] {
    if (!requests) return [];
    const parts = [
        [requests.rateLimited, "rate limited (429)"],
        [requests.blocked, "address not allowed (403)"],
    ] as const;
    const refused = parts.filter(([count]) => count > 0);
    if (!refused.length) return [];
    return [`Refused    ${refused.map(([count, why]) => `${formatNumber(count)} ${why}`).join(" · ")}`];
}

const deploymentName = ({ commitSha, deploymentId }: MetricDeployment) => commitSha?.slice(0, 7) ?? deploymentId;

function reportText(report: AppMetricsResponse, name: string, environment: string) {
    const { summary, findings, deployments, comparison } = report;
    const step = report.stepSeconds < 3600 ? `${report.stepSeconds / 60} min` : `${report.stepSeconds / 3600} h`;
    const lines = [
        `${name}, ${report.range === "live" ? "the last 15 minutes" : `the last ${report.range}`} (${summary.points} of ${summary.expectedPoints} points, ${step} each)`,
        "",
        ...summaryLines(summary, report.limits),
    ];
    if (deployments.length)
        lines.push(
            "",
            `Deployments: ${deployments.map((item) => `${deploymentName(item)} ${utc(item.at)} (${item.status})`).join(", ")}`,
        );
    if (comparison) lines.push("", ...comparisonLines(comparison, report.limits));
    const noted = [...findings, ...(comparison?.findings ?? [])];
    if (noted.length) {
        lines.push("", ...noted.map(({ level, message }) => `${level === "warn" ? "warn" : "note"}  ${message}`));
        if (noted.some(({ level }) => level === "warn"))
            lines.push(
                "",
                `Next: fastploy logs ${name} --since ${report.range === "live" ? "15m" : report.range}${environment}`,
            );
    }
    return lines.join("\n");
}

function comparisonLines(
    comparison: NonNullable<AppMetricsResponse["comparison"]>,
    limits: AppMetricsResponse["limits"],
) {
    const { deployment, before, after } = comparison;
    return [
        `Around ${deploymentName(deployment)}, deployed ${utc(deployment.at)}`,
        `Before (${utc(before.from)} to ${utc(before.to)}):`,
        ...summaryLines(before.summary, limits).map((line) => `  ${line}`),
        `After (${utc(after.from)} to ${utc(after.to)}):`,
        ...summaryLines(after.summary, limits).map((line) => `  ${line}`),
    ];
}

/** Latest, or an ID, commit or image tag as `rollback --to` takes them. */
async function deploymentId(client: Api, appId: string, name: string, wanted: string) {
    const history = await client.call(v1Contracts.listDeployments, { params: { appId } });
    const found = wanted === "latest" ? history[0] : history.find((item) => named(item, wanted));
    if (!found)
        throw new CliError(
            wanted === "latest" ? `${name} has not been deployed yet.` : `${name} has no Deployment ${wanted}.`,
            "not_found",
        );
    return found.deploymentId;
}

function rangeOf(input: Input) {
    const range = text(input, "range") ?? "1h";
    if (!isMetricRange(range))
        throw new CliError(`--range takes ${METRIC_RANGE_KEYS.join(", ")}; ${range} is none of them.`);
    return range;
}

export const metrics: Command = {
    name: "metrics",
    changes: false,
    summary:
        "A service's CPU, memory, requests, failing requests, response times and restarts over a range, what is worth acting on, and how a deploy changed them",
    usage: "[service]",
    options: {
        ...ENVIRONMENT_OPTION.options,
        range: { type: "string" },
        deployment: { type: "string" },
        points: { type: "boolean" },
    },
    help: {
        ...ENVIRONMENT_OPTION.help,
        range: `${METRIC_RANGE_KEYS.join(", ")} (1h); live is the last 15 minutes`,
        deployment:
            "Compare the hour before a Deployment with the hour after it: latest, or a Deployment ID, commit or image tag",
        points: "With --json, also every point the dashboard charts",
    },
    async run(context, input) {
        const range = rangeOf(input);
        const { client, stack, service } = await linkedService(context, input);
        const wanted = text(input, "deployment");
        const around = wanted && (await deploymentId(client, service.appId, service.name, wanted));
        const report = await client.call(v1Contracts.getAppMetrics, {
            params: { appId: service.appId },
            query: around ? { range, deploymentId: around } : { range },
        });
        const { points, name: _, ...rest } = report;
        return {
            data: { service: service.name, ...rest, ...(flag(input, "points") && { points }) },
            text: reportText(report, service.name, environmentFlag(input, stack)),
        };
    },
};

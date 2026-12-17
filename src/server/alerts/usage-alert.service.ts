import type { AlertKind } from "@prisma/client";
import {
    BYTES_PER_MEGABYTE,
    formatBytes,
    formatCores,
    formatCoresOf,
    formatNumber,
    formatPercent,
    formatResponseTime,
} from "@/shared/format/number";
import type { AppAlertLevels } from "@/shared/model/metrics.model";
import {
    MIN_REQUESTS,
    USAGE_ALERT_KINDS,
    type UsageAlertKind,
    type UsageAlertRuleModel,
    usageAlertRules,
} from "@/shared/model/usage-alert.model";
import { appPath, serverPath } from "@/shared/utils/dashboard-paths.utils";
import dataAccess from "../adapters/db.client";
import alertService, { type AlertInput, appSubjectName, serverSubjectName } from "./alert.service";

const MINUTE = 60_000;
/** An open Alert closes only once usage falls this far under its level, so usage hovering at it never flaps. */
const RESOLVE_SHARE = 0.9;

type Rule = UsageAlertRuleModel & { organizationId: string };

type Reading = { value: number; input: AlertInput };

const serverSelect = {
    id: true,
    name: true,
    computeId: true,
    compute: { select: { name: true, organizationId: true } },
} as const;

const appSelect = {
    id: true,
    name: true,
    projectId: true,
    environmentId: true,
    cpuLimit: true,
    memoryLimit: true,
    project: { select: { name: true, organizationId: true } },
    environment: { select: { name: true, computeId: true } },
} as const;

function windowStart(now: number, minutes: number) {
    return new Date(Math.floor(now / MINUTE) * MINUTE - minutes * MINUTE);
}

/** A window counts only with a row for nearly every minute: a Compute that was unreachable is not judged. */
function covered(rows: number, minutes: number) {
    return rows >= Math.max(1, minutes - 1);
}

function percent(used: number | null, capacity: number | null) {
    return used !== null && capacity ? (used / capacity) * 100 : 0;
}

/** Usage is summed over an App's Replicas, and each Replica has the limit. */
function replicasOf({ replicas }: { replicas: number | null }) {
    return Math.max(1, replicas ?? 0);
}

function perReplicaNote(average: { replicas: number | null }) {
    return replicasOf(average) > 1 ? " per Replica" : "";
}

function over(minutes: number) {
    return minutes === 1 ? "over the last minute" : `over the last ${minutes} minutes`;
}

type ServerGroup = Awaited<ReturnType<UsageAlertService["serverUsage"]>>[number];
type AppGroup = Awaited<ReturnType<UsageAlertService["appUsage"]>>[number];

const SERVER_READINGS: Record<
    Extract<UsageAlertKind, `SERVER_${string}`>,
    (group: ServerGroup, minutes: number) => { value: number; detail: string }
> = {
    SERVER_CPU_HIGH: ({ _avg }, minutes) => {
        const value = percent(_avg.cpuCores, _avg.cpuCapacity);
        return {
            value,
            detail: `CPU averaged ${formatPercent(value)} (${formatCoresOf(_avg.cpuCores ?? 0, _avg.cpuCapacity ?? 0)}) ${over(minutes)}. Apps on it slow down; add a Server, or give busy Apps a CPU limit so they share it.`,
        };
    },
    SERVER_MEMORY_HIGH: ({ _avg }, minutes) => {
        const value = percent(_avg.memoryBytes, _avg.memoryCapacity);
        return {
            value,
            detail: `Memory averaged ${formatPercent(value)} (${formatBytes(_avg.memoryBytes ?? 0)} of ${formatBytes(_avg.memoryCapacity ?? 0)}) ${over(minutes)}. When it runs out, Replicas are stopped; add a Server or lower Apps' memory.`,
        };
    },
    SERVER_DISK_HIGH: ({ _avg }, minutes) => {
        const value = percent(_avg.diskUsedBytes, _avg.diskCapacity);
        return {
            value,
            detail: `Its disk was ${formatPercent(value)} full (${formatBytes(_avg.diskUsedBytes ?? 0)} of ${formatBytes(_avg.diskCapacity ?? 0)}) ${over(minutes)}. When it fills, Replicas are stopped and images cannot be downloaded; free space or give the Server a larger disk.`,
        };
    },
};

const APP_READINGS: Record<
    Extract<UsageAlertKind, `APP_${string}`>,
    (
        group: AppGroup,
        app: { cpuLimit: number | null; memoryLimit: number | null },
        minutes: number,
    ) => {
        value: number;
        detail: string;
    }
> = {
    APP_CPU_HIGH: ({ _avg }, { cpuLimit }, minutes) => {
        const limit = (cpuLimit ?? 0) / 1000;
        const value = percent(_avg.cpuCores, limit * replicasOf(_avg));
        return {
            value,
            detail: `CPU averaged ${formatPercent(value)} of its ${formatCores(limit)} limit${perReplicaNote(_avg)} ${over(minutes)}, so it answers slower. Raise its CPU limit or add Replicas.`,
        };
    },
    APP_MEMORY_HIGH: ({ _avg }, { memoryLimit }, minutes) => {
        const limit = (memoryLimit ?? 0) * BYTES_PER_MEGABYTE;
        const value = percent(_avg.memoryBytes, limit * replicasOf(_avg));
        return {
            value,
            detail: `Memory averaged ${formatPercent(value)} of its ${formatBytes(limit)} limit${perReplicaNote(_avg)} ${over(minutes)}. A Replica that reaches it is stopped and restarted; raise its memory limit or find what keeps growing.`,
        };
    },
    APP_SERVER_ERRORS: ({ _sum }, _app, minutes) => {
        const requests = _sum.requests ?? 0;
        const value = requests >= MIN_REQUESTS ? percent(_sum.responses5xx, requests) : 0;
        return {
            value,
            detail: `${formatPercent(value)} of its ${formatNumber(requests)} requests ${over(minutes)} failed with a 5xx error. Its logs say why.`,
        };
    },
    APP_SLOW_RESPONSES: ({ _avg, _sum }, _app, minutes) => {
        const value = (_sum.requests ?? 0) >= MIN_REQUESTS ? (_avg.responseP95Seconds ?? 0) : 0;
        return {
            value,
            detail: `95% of its requests ${over(minutes)} took up to ${formatResponseTime(value)}. Check its CPU and memory, and the services and databases it calls.`,
        };
    },
};

/**
 * A Server or App without rows for the window, such as on an unreachable Compute, is not judged, so its Alert stays as
 * it was. Turning a kind off closes its Alerts without a "Resolved" message, since nothing got better.
 */
class UsageAlertService {
    async getRules(organizationId: string): Promise<UsageAlertRuleModel[]> {
        const saved = await dataAccess.client.usageAlertRule.findMany({
            where: { organizationId },
            select: { kind: true, enabled: true, threshold: true, minutes: true },
        });
        return usageAlertRules(saved as UsageAlertRuleModel[]);
    }

    /** The levels an App's charts draw: each App rule that is on. */
    async appAlertLevels(organizationId: string): Promise<AppAlertLevels> {
        const rules = await this.getRules(organizationId);
        const level = (kind: UsageAlertKind) => {
            const rule = rules.find((candidate) => candidate.kind === kind);
            return rule?.enabled ? rule.threshold : null;
        };
        return {
            cpuPercent: level("APP_CPU_HIGH"),
            memoryPercent: level("APP_MEMORY_HIGH"),
            serverErrorsPercent: level("APP_SERVER_ERRORS"),
        };
    }

    async saveRules(organizationId: string, rules: UsageAlertRuleModel[]): Promise<void> {
        await dataAccess.client.$transaction(
            rules.map(({ kind, ...rule }) =>
                dataAccess.client.usageAlertRule.upsert({
                    where: { organizationId_kind: { organizationId, kind } },
                    create: { organizationId, kind, ...rule },
                    update: rule,
                }),
            ),
        );
    }

    async check(now = Date.now()): Promise<void> {
        const organizations = await dataAccess.client.organization.findMany({
            where: { compute: { some: {} } },
            select: {
                id: true,
                usageAlertRules: { select: { kind: true, enabled: true, threshold: true, minutes: true } },
                compute: { select: { id: true } },
            },
        });
        const computesOf = new Map(organizations.map(({ id, compute }) => [id, compute.map((c) => c.id)]));
        const rules = organizations.flatMap(({ id, usageAlertRules: saved }) =>
            usageAlertRules(saved as UsageAlertRuleModel[]).map((rule) => ({ ...rule, organizationId: id })),
        );
        const servers = new WindowCache((ids, minutes) => this.serverUsage(ids, minutes, now));
        const apps = new WindowCache((ids, minutes) => this.appUsage(ids, minutes, now));
        await Promise.all(
            USAGE_ALERT_KINDS.map((kind) => {
                const read = (minutes: number, organizationIds: string[]) =>
                    kind.startsWith("SERVER_")
                        ? this.serverReadings(kind as keyof typeof SERVER_READINGS, servers, organizationIds, minutes)
                        : this.appReadings(kind as keyof typeof APP_READINGS, apps, organizationIds, minutes);
                const kindRules = rules.filter((rule) => rule.kind === kind);
                return this.checkKind(kind, kindRules, read, computesOf).catch((error) =>
                    console.error(`[Alerts] The ${kind} check failed.`, error),
                );
            }),
        );
    }

    private async checkKind(
        kind: AlertKind,
        rules: Rule[],
        read: (minutes: number, organizationIds: string[]) => Promise<Reading[]>,
        computesOf: Map<string, string[]>,
    ) {
        const enabled = rules.filter((rule) => rule.enabled);
        const open = new Set(
            (
                await dataAccess.client.alert.findMany({
                    where: { kind, resolvedAt: null },
                    select: { subjectId: true },
                })
            ).map(({ subjectId }) => subjectId),
        );
        const judged = new Set<string>();
        const problems: AlertInput[] = [];
        const windows = [...Map.groupBy(enabled, (rule) => rule.minutes)].map(async ([minutes, group]) => {
            const threshold = new Map(group.map((rule) => [rule.organizationId, rule.threshold]));
            return { threshold, readings: await read(minutes, [...threshold.keys()]) };
        });
        for (const { threshold, readings } of await Promise.all(windows)) {
            for (const { input, value } of readings) {
                judged.add(input.subjectId);
                const level = threshold.get(input.organizationId) ?? Number.POSITIVE_INFINITY;
                const floor = open.has(input.subjectId) ? level * RESOLVE_SHARE : level;
                if (value >= floor) problems.push(input);
            }
        }
        const switchedOff = new Set(
            rules.filter((rule) => !rule.enabled).flatMap((rule) => computesOf.get(rule.organizationId) ?? []),
        );
        const off = (alert: { computeId: string | null }) => switchedOff.has(alert.computeId ?? "");
        await alertService.reconcile(kind, problems, (alert) => judged.has(alert.subjectId) || off(alert), off);
    }

    private async serverReadings(
        kind: keyof typeof SERVER_READINGS,
        cache: WindowCache<ServerGroup>,
        organizationIds: string[],
        minutes: number,
    ): Promise<Reading[]> {
        const groups = await cache.get(organizationIds, minutes);
        const nodes = await dataAccess.client.computeNode.findMany({
            where: { status: "ACTIVE", computeId: { in: [...new Set(groups.map(({ computeId }) => computeId))] } },
            select: serverSelect,
        });
        return groups.flatMap((group) => {
            const node = nodes.find(
                ({ computeId, name }) => computeId === group.computeId && name === group.serverName,
            );
            if (!node) return [];
            const { value, detail } = SERVER_READINGS[kind](group, minutes);
            const input: AlertInput = {
                organizationId: node.compute.organizationId,
                kind,
                subjectId: node.id,
                subjectName: serverSubjectName(node.name, node.compute.name),
                path: serverPath(node.computeId, node.name),
                detail,
                computeId: node.computeId,
            };
            return [{ value, input }];
        });
    }

    private async appReadings(
        kind: keyof typeof APP_READINGS,
        cache: WindowCache<AppGroup>,
        organizationIds: string[],
        minutes: number,
    ): Promise<Reading[]> {
        const groups = await cache.get(organizationIds, minutes);
        const apps = await dataAccess.client.app.findMany({
            where: {
                id: { in: groups.map(({ appId }) => appId) },
                previewSourceAppId: null,
                environment: { type: { not: "PREVIEW" } },
            },
            select: appSelect,
        });
        return groups.flatMap((group) => {
            const app = apps.find(({ id }) => id === group.appId);
            if (!app) return [];
            const { value, detail } = APP_READINGS[kind](group, app, minutes);
            const input: AlertInput = {
                organizationId: app.project.organizationId,
                kind,
                subjectId: app.id,
                subjectName: appSubjectName(app.name, app),
                path: appPath({ ...app, appId: app.id }),
                detail,
                appId: app.id,
                computeId: app.environment.computeId,
            };
            return [{ value, input }];
        });
    }

    async serverUsage(organizationIds: string[], minutes: number, now: number) {
        const groups = await dataAccess.client.serverMetric.groupBy({
            by: ["computeId", "serverName"],
            where: {
                resolution: "MINUTE",
                at: { gte: windowStart(now, minutes) },
                compute: { organizationId: { in: organizationIds } },
            },
            _avg: {
                cpuCores: true,
                cpuCapacity: true,
                memoryBytes: true,
                memoryCapacity: true,
                diskUsedBytes: true,
                diskCapacity: true,
            },
            _count: { _all: true },
        });
        return groups.filter(({ _count }) => covered(_count._all, minutes));
    }

    async appUsage(organizationIds: string[], minutes: number, now: number) {
        const groups = await dataAccess.client.appMetric.groupBy({
            by: ["appId"],
            where: {
                resolution: "MINUTE",
                at: { gte: windowStart(now, minutes) },
                app: { project: { organizationId: { in: organizationIds } } },
            },
            _avg: { cpuCores: true, memoryBytes: true, replicas: true, responseP95Seconds: true },
            _sum: { requests: true, responses5xx: true },
            _count: { _all: true },
        });
        return groups.filter(({ _count }) => covered(_count._all, minutes));
    }
}

/** One grouped query per window length and set of Organizations, shared by every kind that reads it. */
class WindowCache<T> {
    private readonly reads = new Map<string, Promise<T[]>>();

    constructor(private readonly load: (organizationIds: string[], minutes: number) => Promise<T[]>) {}

    get(organizationIds: string[], minutes: number) {
        const key = `${minutes}:${[...organizationIds].sort().join(",")}`;
        let read = this.reads.get(key);
        if (!read) {
            read = this.load(organizationIds, minutes);
            this.reads.set(key, read);
        }
        return read;
    }
}

const usageAlertService = new UsageAlertService();
export default usageAlertService;

import type { AlertKind } from "@prisma/client";
import type * as z from "zod";
import type { AlertRow } from "@/shared/contracts/app/alerts";
import type {
    overviewAppSchema,
    overviewAppUsageSchema,
    overviewComputeSchema,
    overviewDataSchema,
    overviewDeploymentSchema,
} from "@/shared/contracts/app/overview";
import { environmentLabel } from "@/shared/format/environment";
import { alertKindLabels } from "@/shared/model/alert.model";
import type { DeploymentStatus } from "@/shared/model/deployment-info.model";
import { type DeploymentRecordStatus, describeStatus } from "@/shared/status/registry";
import { appPath } from "@/shared/utils/dashboard-paths.utils";
import { DISK_USAGE_THRESHOLDS } from "@/shared/utils/disk-usage.utils";

export type OverviewApp = z.output<typeof overviewAppSchema>;
export type OverviewProject = OverviewData["projects"][number];
export type OverviewDeployment = z.output<typeof overviewDeploymentSchema>;
/** An open Alert as Needs attention shows it, from the Alerts page's list. */
export type OverviewAlert = Pick<AlertRow, "id" | "kind" | "subjectName" | "detail" | "path" | "appId" | "openedAt">;
export type OverviewCompute = z.output<typeof overviewComputeSchema>;
export type OverviewAppUsage = z.output<typeof overviewAppUsageSchema>;
export type OverviewData = z.output<typeof overviewDataSchema>;

/**
 * How the Overview groups an App's live state. "checking" has not loaded yet; "unknown" loaded and its Servers
 * could not be reached or were lost.
 */
export type AppState = "running" | "busy" | "failed" | "stopped" | "unknown" | "checking";

const STATE_OF: Partial<Record<DeploymentStatus, AppState>> = {
    DEPLOYED: "running",
    BUILDING: "busy",
    DEPLOYING: "busy",
    PENDING: "busy",
    // Stopping is not a deploy: the design draws it as the stop it ends in.
    SHUTTING_DOWN: "stopped",
    ERROR: "failed",
    SHUTDOWN: "stopped",
};

export function appState(status: DeploymentStatus | undefined): AppState {
    if (!status) return "checking";
    return STATE_OF[status] ?? "unknown";
}

export type StateCounts = Record<AppState, number>;

export function countStates(states: AppState[]): StateCounts {
    const counts: StateCounts = { running: 0, busy: 0, failed: 0, stopped: 0, unknown: 0, checking: 0 };
    for (const state of states) counts[state]++;
    return counts;
}

type Answer = { title: string; tone: "success" | "danger" | "info" | "neutral" };

const apps = (count: number) => (count === 1 ? "App" : "Apps");

/** "Can't reach 3 Apps", or "Can't reach 3 of 10 Apps" when others answered. */
function unreachable(total: number, unknown: number) {
    return unknown === total
        ? `Can't reach ${total} ${apps(total)}`
        : `Can't reach ${unknown} of ${total} ${apps(total)}`;
}

/**
 * The Overview's title, which answers "is anything broken?". A state that has not loaded yet is
 * "Checking", never a failure; an App whose Compute cannot be reached says so instead of checking forever.
 */
export function overviewAnswer(total: number, counts: StateCounts): Answer {
    if (total === 0) return { title: "No Apps yet", tone: "neutral" };
    if (counts.failed > 0) return { title: `${counts.failed} of ${total} ${apps(total)} failed`, tone: "danger" };
    if (counts.checking === total) return { title: `Checking ${total} ${apps(total)}`, tone: "neutral" };
    if (counts.unknown > 0) return { title: unreachable(total, counts.unknown), tone: "neutral" };
    if (counts.busy > 0) return { title: `${counts.busy} of ${total} ${apps(total)} deploying`, tone: "info" };
    if (counts.running === total) {
        return { title: total === 1 ? "Your App is running" : `All ${total} Apps are running`, tone: "success" };
    }
    return { title: `${counts.running} of ${total} ${apps(total)} running`, tone: "neutral" };
}

export type AttentionItem = {
    id: string;
    /** What is wrong, worst first. */
    reasons: string[];
    subject: string;
    detail?: string;
    href: string;
    /** The logs that show why, when they are not on the page `href` opens. */
    logsHref?: string;
    /** The open Alerts behind the row, which marking it read covers; none for a failed App without an Alert. */
    alertIds: string[];
    /** Red for what takes something down or failed, amber for what only needs a look. */
    tone: "danger" | "warning";
    /** When the worst problem began: its Alert opened, or the failed App's Deployment started. */
    at?: Date | string;
};

/** A failed App that no open Alert names yet. */
const APP_FAILED = "APP_FAILED";
type Reason = AlertKind | typeof APP_FAILED;

/** Worst first: what takes an App or a Server down, then what will, then what only needs a look. */
const REASON_RANK: Reason[] = [
    "SERVER_OFFLINE",
    "STUCK_ON_LOST_SERVER",
    "VOLUME_UNHEALTHY",
    "SERVER_UNHEALTHY",
    "APP_NOT_RUNNING",
    "REPLICA_CRASH_LOOP",
    "REPLICA_OUT_OF_MEMORY",
    "IMAGE_PULL_FAILED",
    "DEPLOYMENT_FAILED",
    APP_FAILED,
    "CERTIFICATE_FAILED",
    "VOLUME_FULL",
    "SERVER_VOLUME_SPACE_LOW",
    "BACKUP_FAILED",
    "CRON_JOB_FAILED",
    "BACKUP_STUCK",
    "SYSTEM_UPDATE_FAILED",
    "SERVER_WORK_FAILED",
    "SERVER_SECURITY_RISK",
    "SERVER_PORT_EXPOSED",
    "SERVER_PORT_BLOCKED",
    "SERVER_SIGN_IN",
    "COMPUTE_CREDENTIALS_EXPIRING",
    "CERTIFICATE_EXPIRING",
    "BACKUP_OVERDUE",
    "SERVER_SECURITY_UPDATES",
    "SERVER_OS_UNSUPPORTED",
];
/** Where a reason sorts, worst first; the Alerts page orders an App's Alerts the same way. */
export const alertRank = (reason: Reason) => REASON_RANK.indexOf(reason);
/** The first reason that only needs a look: everything ranked before it fails or takes something down. */
const FIRST_WARNING = alertRank("VOLUME_FULL");
const attentionTone = (reason: Reason): AttentionItem["tone"] =>
    alertRank(reason) < FIRST_WARNING ? "danger" : "warning";
const REPLICA_PROBLEMS: Reason[] = ["REPLICA_CRASH_LOOP", "REPLICA_OUT_OF_MEMORY"];
/** Alerts about a part of an App, named by its mount path, not about the App as a whole. */
const VOLUME_PROBLEMS: AlertKind[] = ["VOLUME_FULL", "VOLUME_UNHEALTHY"];

/**
 * The App an Alert is about as a whole, whose row it joins. A Volume's Alerts keep their own row, so its mount
 * path and "This Volume…" stay together.
 */
export function wholeAppId({ kind, appId }: Pick<OverviewAlert, "kind" | "appId">) {
    return VOLUME_PROBLEMS.includes(kind) ? undefined : (appId ?? undefined);
}

type Finding = { reason: Reason; detail?: string; href: string; alertId?: string; at?: Date | string };
type OverviewAppInProject = OverviewApp & { projectId: string; projectName: string };

/**
 * What needs someone, one row per App or other subject: its open Alerts and, for a failed App, its
 * failure, merged and worst first. `latestFailure` gives a failed App's most recent failed
 * Deployment, whose message says why and whose logs show it.
 */
export function attentionItems(
    alerts: OverviewAlert[],
    apps: OverviewAppInProject[],
    failedAppIds: Set<string>,
    latestFailure: (appId: string) => OverviewDeployment | undefined,
): AttentionItem[] {
    const subjects = groupFindings(alerts, apps, failedAppIds, latestFailure);
    const appsById = new Map(apps.map((app) => [app.id, app]));
    const items = [...subjects].map(([id, { subject, appId, findings }]) => {
        const sorted = [...findings].sort((a, b) => alertRank(a.reason) - alertRank(b.reason));
        return {
            rank: alertRank(sorted[0].reason),
            item: {
                id,
                reasons: [...new Set(sorted.map(({ reason }) => reasonLabel(reason)))],
                subject,
                detail: sorted.find(({ detail }) => detail)?.detail,
                href: sorted[0].href,
                logsHref: appId && logsHref(appsById.get(appId), sorted, latestFailure(appId)),
                alertIds: sorted.flatMap(({ alertId }) => (alertId ? [alertId] : [])),
                tone: attentionTone(sorted[0].reason),
                at: sorted[0].at,
            },
        };
    });
    return items.sort((a, b) => a.rank - b.rank).map(({ item }) => item);
}

type Subject = { subject: string; appId?: string; findings: Finding[] };

/** Every finding under its App, or under its subject's name for anything that is not an App. */
function groupFindings(
    alerts: OverviewAlert[],
    apps: OverviewAppInProject[],
    failedAppIds: Set<string>,
    latestFailure: (appId: string) => OverviewDeployment | undefined,
) {
    const subjects = new Map<string, Subject>();
    const add = (key: string, subject: string, appId: string | undefined, finding: Finding) => {
        const entry = subjects.get(key) ?? { subject, appId, findings: [] };
        entry.findings.push(finding);
        subjects.set(key, entry);
    };
    const appsById = new Map(apps.map((app) => [app.id, app]));
    for (const alert of alerts) add(...alertFinding(alert, appsById));
    for (const id of failedAppIds) {
        const app = appsById.get(id);
        if (!app || subjects.has(id)) continue;
        add(id, appSubject(app), id, {
            reason: APP_FAILED,
            detail: latestFailure(id)?.errorMessage ?? undefined,
            href: appPath({ ...app, appId: id, tab: "deployments" }),
            at: latestFailure(id)?.createdAt,
        });
    }
    return subjects;
}

/** Where an Alert's finding goes: its row's key, the row's subject and App, and the finding itself. */
function alertFinding(
    alert: OverviewAlert,
    appsById: Map<string, OverviewAppInProject>,
): [string, string, string | undefined, Finding] {
    const appId = wholeAppId(alert);
    // Every Project's PostgreSQL has a "/var/lib/fp-postgres of PostgreSQL"; its App tells them apart.
    const key = appId ?? `subject:${alert.appId ?? ""}/${alert.subjectName}`;
    const subject = alertSubject(alert, appId, appsById.get(alert.appId ?? ""));
    return [
        key,
        subject,
        appId,
        {
            reason: alert.kind,
            detail: alert.detail || undefined,
            href: alert.path,
            alertId: alert.id,
            at: alert.openedAt,
        },
    ];
}

function reasonLabel(reason: Reason) {
    return reason === APP_FAILED ? "Failed" : alertKindLabels[reason];
}

/** A crashing App's runtime logs, or the logs of the Deployment that failed. */
function logsHref(app: OverviewAppInProject | undefined, findings: Finding[], failure: OverviewDeployment | undefined) {
    if (!app) return undefined;
    const at = { projectId: app.projectId, environmentId: app.environmentId, appId: app.id };
    if (findings.some(({ reason }) => REPLICA_PROBLEMS.includes(reason))) return appPath({ ...at, tab: "overview" });
    return failure && appPath({ ...at, tab: "deployments", logs: failure.id });
}

/**
 * An App's row names the App; any other row its subject, with the Project and Environment of its App if it has
 * one, in the Overview's "· Shop · Production" form rather than the Alert's own "(Shop · Production)".
 */
function alertSubject(alert: OverviewAlert, appId: string | undefined, app: OverviewAppInProject | undefined) {
    if (!app) return alert.subjectName;
    if (appId) return appSubject(app);
    const subject = alert.subjectName.replace(/ \([^()]+ · [^()]+\)$/, "");
    return `${subject} · ${app.projectName} · ${environmentLabel(app.environmentName)}`;
}

/** "web · Shop · Production", the way every Overview row names an App. */
function appSubject(app: OverviewAppInProject) {
    return `${app.name} · ${app.projectName} · ${environmentLabel(app.environmentName)}`;
}

/** Only the newest failed Deployment of each App says why, so one failure is never repeated down the list. */
export function failureReasons(deployments: OverviewDeployment[]) {
    const seen = new Set<string>();
    const reasons = new Map<string, string>();
    for (const { id, appId, status, errorMessage } of deployments) {
        if (status !== FAILED_DEPLOYMENT || seen.has(appId)) continue;
        seen.add(appId);
        const firstLine = errorMessage?.trim().split("\n")[0];
        if (firstLine) reasons.set(id, firstLine);
    }
    return reasons;
}

/**
 * Projects with a failed App first, then the one deployed most recently, then the largest; the order is stable
 * otherwise. A Project with no recent deploy sorts after those with one.
 */
export function projectsByAttention(
    projects: OverviewProject[],
    stateOf: (appId: string) => AppState,
    lastDeployed: Map<string, string> = new Map(),
) {
    const failing = (project: OverviewProject) => project.apps.some(({ id }) => stateOf(id) === "failed");
    const deployedAt = (project: OverviewProject) => Date.parse(lastDeployed.get(project.id) ?? "") || 0;
    return [...projects].sort(
        (a, b) =>
            Number(failing(b)) - Number(failing(a)) || deployedAt(b) - deployedAt(a) || b.apps.length - a.apps.length,
    );
}

/** "6 Apps · 3 Environments": the Environments that hold an App the person may read. */
export function projectFacts(project: OverviewProject) {
    const environments = new Set(project.apps.map(({ environmentId }) => environmentId)).size;
    const appCount = project.apps.length;
    if (appCount === 0) return "No Apps yet";
    return `${appCount} ${apps(appCount)} · ${environments} ${environments === 1 ? "Environment" : "Environments"}`;
}

/** Each App's newest Deployment among the recent ones, which come newest first. */
export function latestDeployments(deployments: OverviewDeployment[]) {
    const latest = new Map<string, OverviewDeployment>();
    for (const deployment of deployments) if (!latest.has(deployment.appId)) latest.set(deployment.appId, deployment);
    return latest;
}

/**
 * A Deployment that was a deploy, by its stored status (AppDeployment.status, which the Overview sends): one a newer
 * request replaced before it finished, or one cancelled, is not.
 */
const DEPLOY_ATTEMPTS: ReadonlySet<string> = new Set<DeploymentRecordStatus>([
    "PENDING",
    "BUILDING",
    "DEPLOYING",
    "APPLIED",
    "ERROR",
]);

/** A deploy that failed; the App keeps serving its previous version. */
export const FAILED_DEPLOYMENT: DeploymentRecordStatus = "ERROR";

/** The newest recent deploy, whatever came of it. */
export function lastDeployment(deployments: OverviewDeployment[]) {
    return deployments.find(({ status }) => DEPLOY_ATTEMPTS.has(status));
}

/**
 * When each Project's newest deploy started, for the Projects among the recent Deployments only: the Overview reads
 * no older history, and no time a deploy finished, so any other Project's is not known and none is claimed live.
 */
export function lastDeployedByProject(deployments: OverviewDeployment[]) {
    const deployed = new Map<string, string>();
    for (const { projectId, status, createdAt } of deployments)
        if (DEPLOY_ATTEMPTS.has(status) && !deployed.has(projectId)) deployed.set(projectId, createdAt);
    return deployed;
}

/**
 * An App's cell as the design draws it: its live state, and "attn" for one that runs while its newest deploy failed,
 * which still serves its previous version.
 */
export type CellState = "running" | "attn" | "deploying" | "failed" | "stopped" | "unknown" | "checking";

const CELL_STATE: Record<AppState, CellState> = {
    running: "running",
    busy: "deploying",
    failed: "failed",
    stopped: "stopped",
    unknown: "unknown",
    checking: "checking",
};

export function cellState(state: AppState, lastDeployFailed: boolean): CellState {
    return state === "running" && lastDeployFailed ? "attn" : CELL_STATE[state];
}

/** Cells on one line before the last counts the rest: ten on a wide screen, six on a phone. */
const WIDE_CELLS = 10;
const PHONE_CELLS = 6;

/**
 * How an Environment's cells fit its line: how many render, from which one a phone hides them, and the count the
 * last cell shows on each (0 for none). Both counts render and CSS shows one, so the line never measures itself.
 */
export function cellLayout(count: number) {
    const wideMore = count > WIDE_CELLS ? count - (WIDE_CELLS - 1) : 0;
    const phoneMore = count > PHONE_CELLS ? count - (PHONE_CELLS - 1) : 0;
    return {
        rendered: wideMore ? WIDE_CELLS - 1 : count,
        phoneFrom: phoneMore ? PHONE_CELLS - 1 : count,
        wideMore,
        phoneMore,
    };
}

/** A Project's Apps grouped by Environment, in the order the Environments first appear. */
export function appsByEnvironment(apps: OverviewApp[]) {
    const groups = new Map<string, OverviewApp[]>();
    for (const app of apps) groups.set(app.environmentName, [...(groups.get(app.environmentName) ?? []), app]);
    return [...groups].map(([environmentName, environmentApps]) => ({ environmentName, apps: environmentApps }));
}

/** Deployments that shipped one change together: the same commit or tag of one Environment, in one status. */
export type DeploymentGroup = { id: string; deployments: OverviewDeployment[] };

/** How far apart the Deployments of one push may start and still read as one change. */
const SAME_CHANGE_MS = 15 * 60_000;

/**
 * Newest first, each run of Deployments of the same Environment, source and status as one row: a push that
 * deploys web and engine is one change, not two lines that say the same.
 */
export function groupDeployments(deployments: OverviewDeployment[]): DeploymentGroup[] {
    const groups: DeploymentGroup[] = [];
    for (const deployment of deployments) {
        const last = groups.at(-1)?.deployments;
        if (last && sameChange(last, deployment)) last.push(deployment);
        else groups.push({ id: deployment.id, deployments: [deployment] });
    }
    return groups;
}

function sameChange([first, ...rest]: OverviewDeployment[], next: OverviewDeployment) {
    const sameKey = (["source", "projectName", "environmentName", "status"] as const).every(
        (key) => first[key] === next[key],
    );
    return (
        first.source !== null &&
        sameKey &&
        ![first, ...rest].some(({ appId }) => appId === next.appId) &&
        Math.abs(Date.parse(first.createdAt) - Date.parse(next.createdAt)) <= SAME_CHANGE_MS
    );
}

/** Where a Server's use turns amber and red: CPU and memory as the Compute page's meters, a disk at its own levels. */
export const USAGE_LEVELS = {
    cpuPercent: { warn: 70, critical: 90 },
    ramPercent: { warn: 70, critical: 90 },
    diskPercent: DISK_USAGE_THRESHOLDS,
} as const;

const USAGE_WORDS = { cpuPercent: "CPU", ramPercent: "memory", diskPercent: "disk" } as const;

type ComputeRollup = { text: string; tone: "ok" | "warn" | "danger" };

type UsagePast = { text: string; critical: boolean; over: number };

/** Each figure of a Server's at or past its warn level: "fsn-3 disk 86%", whether it is critical, and by how much. */
function usagePastLevels(server: NonNullable<OverviewCompute["servers"]>[number]): UsagePast[] {
    return (Object.keys(USAGE_LEVELS) as (keyof typeof USAGE_LEVELS)[]).flatMap((key) => {
        const percent = server[key];
        const level = USAGE_LEVELS[key];
        if (percent === undefined || percent < level.warn) return [];
        const text = `${server.name} ${USAGE_WORDS[key]} ${Math.round(percent)}%`;
        return [{ text, critical: percent >= level.critical, over: percent - level.warn }];
    });
}

const worse = (a: UsagePast, b: UsagePast) => Number(b.critical) - Number(a.critical) || b.over - a.over;

/**
 * The word a Compute card ends on: its own status while it is not connected, else the Server furthest past a usage
 * level ("fsn-3 disk 86%"), else Connected. A Server's own state is not in the Overview, so none is claimed.
 */
export function computeRollup(compute: OverviewCompute): ComputeRollup {
    const { label, tone } = describeStatus("compute", compute.status);
    if (tone === "destructive") return { text: label, tone: "danger" };
    if (tone !== "success") return { text: label, tone: "warn" };
    const [worst] = (compute.servers ?? []).flatMap(usagePastLevels).sort(worse);
    if (worst) return { text: worst.text, tone: worst.critical ? "danger" : "warn" };
    return { text: label, tone: "ok" };
}

/**
 * A Needs attention subject as its name and where it sits: "api · Shop · Production", or an Alert's own
 * "api (Shop · Production)" when its App is not one the Overview lists.
 */
export function subjectParts(subject: string) {
    const enclosed = /^(.+?) \(([^()]+)\)$/.exec(subject);
    if (enclosed) return { name: enclosed[1], context: enclosed[2] };
    const [name, ...context] = subject.split(" · ");
    return { name, context: context.join(" · ") };
}

/**
 * The failed Apps Needs attention adds a row for: not one whose open Alerts were all read, which the person already
 * took off the list and the line under the answer keeps counting.
 */
export function failedAppsToList(failedAppIds: string[], readAlerts: Pick<OverviewAlert, "kind" | "appId">[]) {
    const read = new Set(readAlerts.map(wholeAppId).filter(Boolean));
    return new Set(failedAppIds.filter((id) => !read.has(id)));
}

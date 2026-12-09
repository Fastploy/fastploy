import {
    IconLoader2 as BusyIcon,
    IconAlertCircleFilled as FailedIcon,
    IconCircleCheckFilled as HealthyIcon,
    IconAlertTriangleFilled as WarningIcon,
} from "@tabler/icons-react";
import type { ReactNode } from "react";
import type { OutputOf } from "@/shared/api/client";
import type { appContracts } from "@/shared/contracts/app";
import { formatRelativeTime } from "@/shared/format/date";
import { computeFleetStatus } from "@/shared/status/compute";
import EmptyState from "@/web/components/custom/empty-state";
import PageHeader, { PageSection } from "@/web/components/custom/page-header";
import { Button } from "@/web/components/ui/button";
import { Link } from "@/web/components/ui/link";
import { LIST_ROW_LINK, ListRow, ListRowGroup } from "@/web/components/ui/list-row";
import { StatusBadge } from "@/web/components/ui/status-badge";
import { useDateFormat } from "@/web/lib/hooks/use-date-format";
import { cn } from "@/web/lib/utils/utils";
import { AuditAction, ComputeStatusCounts, StateBadge } from "./operator-ui";

type Overview = OutputOf<typeof appContracts.getOperatorOverview>;
type Health = OutputOf<typeof appContracts.getOperatorHealth>;
type StatusCount = { status: string; count: number };
type Tone = "success" | "warning" | "danger" | "info" | "neutral";

const MARKS: Record<Tone, ReactNode> = {
    success: <HealthyIcon className="size-5 text-success" aria-hidden="true" />,
    warning: <WarningIcon className="size-5 text-warning" aria-hidden="true" />,
    danger: <FailedIcon className="size-5 text-danger" aria-hidden="true" />,
    info: <BusyIcon className="size-5 animate-spin text-info" aria-hidden="true" />,
    neutral: null,
};

/** The filled state mark beside a page title that answers "is it fine?", as on the workspace Overview. */
function answerMark(tone: Tone) {
    const mark = MARKS[tone];
    return mark && <span className="flex h-[26px] items-center">{mark}</span>;
}

const plural = (count: number, word: string) => `${count} ${word}${count === 1 ? "" : "s"}`;

function countOf(items: StatusCount[], statuses: string[]) {
    const wanted = new Set(statuses);
    return items.filter(({ status }) => wanted.has(status.toUpperCase())).reduce((sum, { count }) => sum + count, 0);
}

/**
 * The Overview's title: whether every Compute is connected, in the words of the status badges below it and of each
 * Organization's own Overview.
 */
function fleetAnswer(items: StatusCount[]): { title: string; tone: Tone } {
    const { total, connected: ready, attentionLine } = computeFleetStatus(items);
    if (total === 0) return { title: "No Compute connected yet", tone: "neutral" };
    if (attentionLine) return { title: attentionLine, tone: "danger" };
    if (ready === total)
        return { title: total === 1 ? "Compute connected" : `All ${total} Compute connected`, tone: "success" };
    return { title: `${ready} of ${total} Compute connected`, tone: "info" };
}

function overviewContext(counts: Overview["counts"]) {
    return [
        counts.suspendedOrganizations > 0 && `${plural(counts.suspendedOrganizations, "Organization")} suspended`,
        counts.bannedUsers > 0 && `${plural(counts.bannedUsers, "user")} suspended`,
        plural(counts.activeSessions, "active session"),
    ]
        .filter(Boolean)
        .join(" · ");
}

function ViewAll({ href }: { href: string }) {
    return (
        <Button variant="ghost" size="sm" asChild>
            <Link href={href}>View all</Link>
        </Button>
    );
}

function CountRow({ label, count, href }: { label: string; count: number; href?: string }) {
    return (
        <ListRow interactive={Boolean(href)} className="relative justify-between">
            {href ? (
                <Link href={href} className={cn("text-label-14", LIST_ROW_LINK)}>
                    {label}
                </Link>
            ) : (
                <span className="text-label-14">{label}</span>
            )}
            <span className="font-mono text-copy-13 tabular-nums text-muted-foreground">{count}</span>
        </ListRow>
    );
}

/** The console's Overview: whether the fleet is connected, then recent operator activity beside the counts. */
export function OverviewBoard({ overview }: { overview: Overview }) {
    const { formatDateTime } = useDateFormat();
    const { counts } = overview;
    const answer = fleetAnswer(overview.computeStatus);
    return (
        <>
            <PageHeader leading={answerMark(answer.tone)} title={answer.title} description={overviewContext(counts)} />
            <div className="grid items-start gap-6 lg:grid-cols-[minmax(0,2fr)_minmax(0,1fr)]">
                <PageSection
                    title="Recent activity"
                    actions={overview.recentAudit.length > 0 && <ViewAll href="/operator/audit" />}
                >
                    {overview.recentAudit.length ? (
                        <ListRowGroup>
                            {overview.recentAudit.map((event) => (
                                <ListRow key={event.id}>
                                    <span className="min-w-0 flex-1">
                                        <AuditAction action={event.action} />
                                        <span
                                            className="block truncate text-copy-13 text-muted-foreground"
                                            title={event.actorEmail ?? undefined}
                                        >
                                            {event.actorEmail ?? "System"}
                                            <span className="md:hidden"> · {formatRelativeTime(event.createdAt)}</span>
                                        </span>
                                    </span>
                                    <span
                                        className="shrink-0 whitespace-nowrap text-right text-copy-13 text-muted-foreground max-md:hidden"
                                        title={formatDateTime(event.createdAt)}
                                    >
                                        {formatRelativeTime(event.createdAt)}
                                    </span>
                                    {event.outcome !== "SUCCESS" && <StateBadge status={event.outcome} />}
                                </ListRow>
                            ))}
                        </ListRowGroup>
                    ) : (
                        <EmptyState size="sm" title="No activity yet" />
                    )}
                </PageSection>
                <div className="flex min-w-0 flex-col gap-6">
                    <PageSection title="Platform">
                        <ListRowGroup>
                            <CountRow
                                label="Organizations"
                                count={counts.organizations}
                                href="/operator/organizations"
                            />
                            <CountRow label="Users" count={counts.users} href="/operator/users" />
                            <CountRow label="Active Servers" count={counts.activeServers} />
                            <CountRow label="Projects" count={counts.projects} />
                            <CountRow label="Apps" count={counts.apps} />
                        </ListRowGroup>
                    </PageSection>
                    <PageSection title="Compute" actions={counts.computes > 0 && <ViewAll href="/operator/computes" />}>
                        <ComputeStatusCounts items={overview.computeStatus} />
                    </PageSection>
                </div>
            </div>
        </>
    );
}

const SLOW_MS = 100;
const VERY_SLOW_MS = 250;

/** Platform health's title: the first thing that is wrong, or that nothing is. */
function healthAnswer(health: Health): { title: string; tone: Tone } {
    const missing = health.config.filter((item) => !item.configured).length;
    const computes = health.computeHealth.reduce((sum, { count }) => sum + count, 0);
    const notReady = computes - countOf(health.computeHealth, ["READY"]);
    if (missing > 0) return { title: `${plural(missing, "required setting")} missing`, tone: "danger" };
    if (health.worker?.gatewayDown) return { title: "The worker cannot reach any Compute", tone: "danger" };
    if (health.database.latencyMs >= VERY_SLOW_MS) return { title: "The database is slow", tone: "danger" };
    if (notReady > 0) return { title: `${notReady} of ${computes} Compute not connected`, tone: "warning" };
    if (health.database.latencyMs >= SLOW_MS) return { title: "The database is slower than usual", tone: "warning" };
    return { title: "Everything is healthy", tone: "success" };
}

function latencyTone(latencyMs: number) {
    if (latencyMs >= VERY_SLOW_MS) return "text-danger";
    return latencyMs >= SLOW_MS ? "text-warning" : "text-muted-foreground";
}

/**
 * The worker's last heartbeat, and whether it reaches the API's Agent gateway, its way to every Compute: a restart of
 * the API takes it away for seconds, and past two minutes the worker cannot reach any Compute.
 */
function WorkerRows({
    worker,
    formatDateTime,
}: {
    worker: Health["worker"];
    formatDateTime: ReturnType<typeof useDateFormat>["formatDateTime"];
}) {
    if (!worker)
        return (
            <ListRow className="justify-between">
                <span className="text-label-14">Worker</span>
                <StateBadge status="MISSING" />
            </ListRow>
        );
    const since = worker.gatewayUnreachableSince;
    return (
        <>
            <ListRow className="justify-between">
                <span className="text-label-14">Worker heartbeat</span>
                <span className="text-copy-13 text-muted-foreground">{formatDateTime(worker.beatAt, true)}</span>
            </ListRow>
            <ListRow className="justify-between">
                <span className="text-label-14">Agent gateway, from the worker</span>
                {since ? (
                    <StatusBadge tone={worker.gatewayDown ? "destructive" : "warning"}>
                        {`Unreachable since ${formatDateTime(since, true)}`}
                    </StatusBadge>
                ) : (
                    <StatusBadge tone="success">Reachable</StatusBadge>
                )}
            </ListRow>
        </>
    );
}

export function HealthBoard({ health }: { health: Health }) {
    const { formatDateTime } = useDateFormat();
    const answer = healthAnswer(health);
    return (
        <>
            <PageHeader
                leading={answerMark(answer.tone)}
                title={answer.title}
                description={`Checked ${formatDateTime(health.generatedAt, true)}`}
            />
            <div className="grid items-start gap-6 lg:grid-cols-2">
                <PageSection title="Control plane">
                    <ListRowGroup>
                        <ListRow className="justify-between">
                            <span className="text-label-14">Database round trip</span>
                            <span
                                className={cn(
                                    "font-mono text-copy-13 tabular-nums",
                                    latencyTone(health.database.latencyMs),
                                )}
                            >
                                {health.database.latencyMs} ms
                            </span>
                        </ListRow>
                        <WorkerRows worker={health.worker} formatDateTime={formatDateTime} />
                        {health.config.map((item) => (
                            <ListRow key={item.key} className="justify-between">
                                <code className="min-w-0 truncate font-mono text-copy-13">{item.key}</code>
                                <StateBadge status={item.configured ? "CONFIGURED" : "MISSING"} />
                            </ListRow>
                        ))}
                    </ListRowGroup>
                </PageSection>
                <PageSection title="Compute">
                    <ComputeStatusCounts items={health.computeHealth} />
                </PageSection>
            </div>
        </>
    );
}

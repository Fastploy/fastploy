import {
    IconAlertCircleFilled as FailedIcon,
    IconFileText,
    IconAlertTriangleFilled as WarningIcon,
} from "@tabler/icons-react";
import { useShallow } from "zustand/react/shallow";
import { formatRelativeTime } from "@/shared/format/date";
import { environmentLabel } from "@/shared/format/environment";
import { splitDetail } from "@/shared/model/alert.model";
import type { ComputeOptionModel } from "@/shared/model/compute-management.model";
import { computeFleetStatus } from "@/shared/status/compute";
import { ErrorBlock } from "@/web/components/custom/error-block";
import PageHeader, { PageSection } from "@/web/components/custom/page-header";
import { TechnicalDetails } from "@/web/components/custom/technical-details";
import { Button } from "@/web/components/ui/button";
import { Link } from "@/web/components/ui/link";
import { LIST_ROW_LINK } from "@/web/components/ui/list-row";
import { StatusBadge } from "@/web/components/ui/status-badge";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/web/components/ui/tooltip";
import { presentFailure } from "@/web/lib/api/problem-ui";
import { openAlerts, useAlertReads, useAlerts } from "@/web/lib/hooks/use-alerts";
import { useAppStatus } from "@/web/lib/states/zustand.states";
import { SUMMARY_ROWS } from "@/web/lib/utils/pagination.utils";
import { cn } from "@/web/lib/utils/utils";
import { ConnectComputeDialog } from "../compute/compute-dialogs";
import { EditProjectDialog } from "../projects/edit-project-dialog";
import {
    type AppState,
    type AttentionItem,
    appState,
    attentionItems,
    countStates,
    type OverviewData,
    type OverviewDeployment,
    overviewAnswer,
    type StateCounts,
} from "./overview.utils";
import { FleetSection } from "./overview-fleet";
import { BusiestAppsSection, ComputeSection, RecentDeploymentsSection } from "./overview-panels";

export default function OverviewDashboard({
    data,
    computeOptions,
}: {
    data: OverviewData;
    computeOptions: ComputeOptionModel[];
}) {
    const apps = data.projects.flatMap((project) =>
        project.apps.map((app) => ({ ...app, projectId: project.id, projectName: project.name })),
    );
    // Each App's deploy status only, so replica counts and resource versions do not render the page again.
    const statuses = useAppStatus(
        useShallow((state) => apps.map(({ id }) => state.appStatus.get(id)?.deploymentStatus)),
    );
    const states = new Map(apps.map(({ id }, index) => [id, appState(statuses[index])]));
    const stateOf = (appId: string): AppState => states.get(appId) ?? "checking";
    const counts = countStates(apps.map(({ id }) => stateOf(id)));
    const answer = overviewAnswer(apps.length, counts);
    const reads = useAlertReads();
    const alertList = useAlerts();
    const alerts = openAlerts(alertList.data ?? []);
    const unreadAlerts = alerts.unread;
    const readOpenAlerts = alerts.read.length;
    const attention = attentionItems(
        unreadAlerts,
        apps,
        new Set(apps.filter(({ id }) => stateOf(id) === "failed").map(({ id }) => id)),
        (appId) => data.deployments.find((deployment) => deployment.appId === appId && deployment.status === "ERROR"),
    );
    const hasCompute = data.computes.length > 0;
    const createProject = data.isAdmin && hasCompute && <EditProjectDialog computeResources={computeOptions} />;

    return (
        <>
            <PageHeader
                title={answer.title}
                description={overviewContext(data, counts, readOpenAlerts, stateOf)}
                actions={data.projects.length > 0 && createProject}
            />
            {/* Without the list, an empty Needs attention would claim nothing is wrong. */}
            {alertList.error && !alertList.data && <ErrorBlock presentation={presentFailure(alertList.error)} />}
            {attention.length > 0 && (
                <AttentionSection items={attention} onRead={(ids) => reads.mark(ids, true, true)} />
            )}
            <FleetSection
                projects={data.projects}
                statuses={new Map(apps.map(({ id }, i) => [id, statuses[i]]))}
                // A Project runs on a Compute, so without one the first step is adding it.
                emptyAction={createProject || (data.isAdmin && <ConnectComputeDialog />)}
                emptyHint={projectsEmptyHint(data.isAdmin, hasCompute)}
            />
            <ActivitySections data={data} hasApps={apps.length > 0} />
        </>
    );
}

/** Recent Deployments beside where they run and how busy; each shows only when it has something to say. */
function ActivitySections({ data, hasApps }: { data: OverviewData; hasApps: boolean }) {
    const side = sideSections(data);
    if (!hasApps && side.length === 0) return null;
    return (
        <div
            className={cn(
                "grid items-start gap-x-12 gap-y-8",
                side.length > 0 && "lg:grid-cols-[minmax(0,1fr)_var(--container-aside)]",
            )}
        >
            {hasApps && <RecentDeploymentsSection deployments={data.deployments} />}
            {side.length > 0 && (
                <aside aria-label="Compute and usage" className="flex min-w-0 flex-col gap-8">
                    {side}
                </aside>
            )}
        </div>
    );
}

/** Compute for owners and admins who have one, and the busiest Apps when any use something. */
function sideSections(data: OverviewData) {
    const sections: React.ReactNode[] = [];
    if (data.isAdmin && data.computes.length > 0)
        sections.push(<ComputeSection key="compute" computes={data.computes} />);
    if (data.busiestApps?.length) sections.push(<BusiestAppsSection key="busiest" apps={data.busiestApps} />);
    return sections;
}

function projectsEmptyHint(isAdmin: boolean, hasCompute: boolean) {
    if (!isAdmin) return "Ask an owner or admin for access to a Project.";
    return hasCompute ? undefined : "Add a Compute to run them on first.";
}

/** The line under the answer: what else is true right now, and when something last shipped. */
function overviewContext(
    data: OverviewData,
    counts: StateCounts,
    readOpenAlerts: number,
    stateOf: (appId: string) => AppState,
) {
    const latest = data.deployments[0];
    const parts = [
        survivedFailureLine(data.deployments, stateOf),
        // Read Alerts leave Needs attention, but the line keeps saying they are not fixed.
        readOpenAlerts > 0 && `${readOpenAlerts} read ${readOpenAlerts === 1 ? "Alert" : "Alerts"} still open`,
        counts.failed > 0 && counts.busy > 0 && deployingLine(data.deployments, counts.busy),
        counts.stopped > 0 && `${counts.stopped} stopped`,
        data.isAdmin && computeContext(data.computes),
        latest && `Last deployed ${formatRelativeTime(new Date(latest.createdAt))}`,
    ];
    return parts.filter(Boolean).join(" · ") || undefined;
}

const DAY_MS = 24 * 60 * 60_000;

/**
 * A deploy that failed in the last day while its App kept running its previous version: nothing is down, so it is
 * not in Needs attention, but it did not ship.
 */
function survivedFailureLine(deployments: OverviewDeployment[], stateOf: (appId: string) => AppState) {
    const latestByApp = new Map<string, OverviewDeployment>();
    for (const deployment of deployments)
        if (!latestByApp.has(deployment.appId)) latestByApp.set(deployment.appId, deployment);
    const survived = [...latestByApp.values()].filter(
        ({ appId, status, createdAt }) =>
            status === "ERROR" && stateOf(appId) === "running" && Date.now() - new Date(createdAt).getTime() < DAY_MS,
    );
    if (survived.length === 0) return undefined;
    const ago = formatRelativeTime(new Date(survived[0].createdAt));
    return survived.length === 1
        ? `1 deploy failed ${ago}, its previous version still running`
        : `${survived.length} deploys failed in the last day, their previous versions still running`;
}

/** "web in Staging is deploying", or "3 deploying". */
function deployingLine(deployments: OverviewDeployment[], busy: number) {
    const active = deployments.find(({ status }) => ACTIVE_DEPLOYMENT.has(status));
    if (busy === 1 && active) return `${active.appName} in ${environmentLabel(active.environmentName)} is deploying`;
    return `${busy} deploying`;
}

const ACTIVE_DEPLOYMENT = new Set(["PENDING", "BUILDING", "DEPLOYING"]);

/**
 * The Compute's state in words: what needs attention, counted as the operator console counts it, or a single
 * Compute's high availability ("Frankfurt survives losing 1 Server").
 */
function computeContext(computes: OverviewData["computes"]) {
    const attention = computeFleetStatus(computes.map(({ status }) => ({ status, count: 1 }))).attentionLine;
    if (attention) return attention;
    const [only] = computes;
    return computes.length === 1 && only.resilience ? `${only.name} ${only.resilience}` : undefined;
}

function AttentionSection({ items, onRead }: { items: AttentionItem[]; onRead: (alertIds: string[]) => void }) {
    return (
        <PageSection
            title="Needs attention"
            fact={items.length}
            actions={
                items.length > SUMMARY_ROWS && (
                    <Button variant="ghost" size="sm" asChild>
                        <Link href="/alerts">View all</Link>
                    </Button>
                )
            }
        >
            <ul className="flex flex-col gap-3">
                {items.slice(0, SUMMARY_ROWS).map((item) => (
                    <AttentionRow
                        key={item.id}
                        item={item}
                        onRead={item.alertIds.length > 0 ? () => onRead(item.alertIds) : undefined}
                    />
                ))}
            </ul>
        </PageSection>
    );
}

const ATTENTION_LOOK = {
    danger: {
        card: "border-danger/30 bg-danger/5",
        icon: <FailedIcon className="size-5 shrink-0 text-danger" aria-hidden="true" />,
        badge: "destructive",
    },
    warning: {
        card: "border-warning/30 bg-warning/5",
        icon: <WarningIcon className="size-5 shrink-0 text-warning" aria-hidden="true" />,
        badge: "warning",
    },
} as const;

/**
 * One problem as a card in its colour: red for what fails, amber for what needs a look. An Alert's card can be marked
 * read, which takes it off the Overview until something new opens.
 */
function AttentionRow({ item, onRead }: { item: AttentionItem; onRead?: () => void }) {
    const [worst, ...others] = item.reasons;
    const { summary, technical } = splitDetail(item.detail ?? "");
    const [name, ...context] = item.subject.split(" · ");
    const look = ATTENTION_LOOK[item.tone];
    return (
        <li className={cn("relative flex flex-col gap-3 rounded-lg border p-4 md:flex-row md:items-center", look.card)}>
            {look.icon}
            <div className="min-w-0 flex-1 space-y-1">
                <p className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1">
                    <Link href={item.href} className={cn("truncate text-label-14 text-foreground", LIST_ROW_LINK)}>
                        {name}
                        {context.length > 0 && (
                            <>
                                {" · "}
                                <span className="text-muted-foreground">{context.join(" · ")}</span>
                            </>
                        )}
                    </Link>
                    <StatusBadge tone={look.badge} className="relative z-raised">
                        {worst}
                    </StatusBadge>
                    {others.length > 0 && (
                        <Tooltip>
                            <TooltipTrigger asChild>
                                <span className="relative z-raised shrink-0 cursor-default font-mono text-copy-13 tabular-nums text-muted-foreground">
                                    +{others.length}
                                </span>
                            </TooltipTrigger>
                            <TooltipContent>{others.join(", ")}</TooltipContent>
                        </Tooltip>
                    )}
                </p>
                {summary && (
                    <p className="line-clamp-2 text-copy-13 text-muted-foreground" title={summary}>
                        {summary}
                    </p>
                )}
                {technical && <TechnicalDetails className="relative z-raised pt-1">{technical}</TechnicalDetails>}
            </div>
            <div className="relative z-raised flex shrink-0 flex-wrap gap-2">
                {item.logsHref && (
                    <Button variant="outline" size="sm" asChild>
                        <Link href={item.logsHref}>
                            <IconFileText aria-hidden="true" /> Logs
                        </Link>
                    </Button>
                )}
                {onRead && (
                    <Button variant="secondary" size="sm" onClick={onRead}>
                        Mark as read
                    </Button>
                )}
            </div>
        </li>
    );
}

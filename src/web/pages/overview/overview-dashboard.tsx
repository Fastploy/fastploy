import { IconAlertTriangleFilled, IconCheck, IconCircleXFilled } from "@tabler/icons-react";
import { Fragment } from "react";
import { useShallow } from "zustand/react/shallow";
import { environmentLabel } from "@/shared/format/environment";
import { splitDetail } from "@/shared/model/alert.model";
import type { DeploymentStatus } from "@/shared/model/deployment-info.model";
import { computeFleetStatus } from "@/shared/status/compute";
import type { DeploymentRecordStatus } from "@/shared/status/registry";
import { ErrorBlock } from "@/web/components/custom/error-block";
import { MoreRows } from "@/web/components/custom/list-limit";
import { RelativeTime } from "@/web/components/custom/relative-time";
import { TechnicalDetails } from "@/web/components/custom/technical-details";
import { Button } from "@/web/components/ui/button";
import { Link } from "@/web/components/ui/link";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/web/components/ui/tooltip";
import { presentFailure } from "@/web/lib/api/problem-ui";
import { openAlerts, useAlertReads, useAlerts } from "@/web/lib/hooks/use-alerts";
import { useAppStatus } from "@/web/lib/states/zustand.states";
import { type AppState, isServing, liveAppState } from "@/web/lib/utils/app-state.utils";
import { cn } from "@/web/lib/utils/utils";
import { AddServerLink } from "../compute/add-server-link";
import { NewProjectButton, NewProjectLink } from "../projects/new-project-button";
import {
    type AttentionItem,
    attentionItems,
    countStates,
    FAILED_DEPLOYMENT,
    failedAppsToList,
    lastDeployedByProject,
    lastDeployment,
    latestDeployments,
    type OverviewData,
    type OverviewDeployment,
    overviewAnswer,
    type StateCounts,
    subjectParts,
} from "./overview.utils";
import { type FleetFacts, FleetSection } from "./overview-fleet";
import { BusiestAppsSection, ComputeSection, RecentDeploymentsSection } from "./overview-panels";

/** Needs attention shows three problems; the rest open under them. */
const ATTENTION_ROWS = 3;

export default function OverviewDashboard({ data }: { data: OverviewData }) {
    const apps = data.projects.flatMap((project) =>
        project.apps.map((app) => ({ ...app, projectId: project.id, projectName: project.name })),
    );
    // Each App's deploy status and whether a Replica serves, two primitives per App, so replica counts and resource
    // versions do not render the page again.
    const live = useAppStatus(
        useShallow((state) =>
            apps.flatMap(({ id }) => {
                const status = state.appStatus.get(id);
                return [status?.deploymentStatus, isServing(status)];
            }),
        ),
    );
    const liveById = new Map(
        apps.map(({ id }, index) => {
            const status = live[index * 2] as DeploymentStatus | undefined;
            return [id, { status, ...liveAppState(status, live[index * 2 + 1] === true) }];
        }),
    );
    const statusOf = (appId: string) => liveById.get(appId)?.status;
    const stateOf = (appId: string): AppState => liveById.get(appId)?.state ?? "checking";
    const facts: FleetFacts = {
        statusOf,
        stateOf,
        lastDeployFailed: (appId) => liveById.get(appId)?.lastDeployFailed === true,
        lastDeployed: lastDeployedByProject(data.deployments),
    };
    const counts = countStates(apps.map(({ id }) => stateOf(id)));
    const answer = overviewAnswer(apps.length, counts);
    const reads = useAlertReads();
    const alertList = useAlerts();
    const alerts = openAlerts(alertList.data ?? []);
    const attention = attentionItems(
        alerts.unread,
        apps,
        failedAppsToList(
            apps.filter(({ id }) => stateOf(id) === "failed").map(({ id }) => id),
            alerts.read,
        ),
        (appId) =>
            data.deployments.find(
                (deployment) => deployment.appId === appId && deployment.status === FAILED_DEPLOYMENT,
            ),
    );
    const hasCompute = data.computes.length > 0;
    const context = overviewContext(data, counts, alerts.read.length, stateOf);

    return (
        <>
            <div className="page-head">
                <div className="min-w-0">
                    <h1>{answer.title}</h1>
                    {context.length > 0 && (
                        <p className="sub">
                            {context.map((part, index) => (
                                <Fragment key={part.key}>
                                    {index > 0 && <span className="sep-dot" />}
                                    <span>{part.node}</span>
                                </Fragment>
                            ))}
                        </p>
                    )}
                </div>
                {data.isAdmin && hasCompute && (
                    <div className="actions">
                        <NewProjectButton variant="secondary" />
                    </div>
                )}
            </div>
            {/* Without the list, an empty Needs attention would claim nothing is wrong. */}
            {alertList.error && !alertList.data && (
                <ErrorBlock presentation={presentFailure(alertList.error)} onRetry={alertList.refetch} />
            )}
            {attention.length > 0 && (
                <AttentionSection items={attention} onRead={(ids) => reads.mark(ids, true, true)} />
            )}
            <FleetSection
                projects={data.projects}
                facts={facts}
                // A Project runs on a Compute, so without one the first step is adding it.
                emptyAction={data.isAdmin && (hasCompute ? <NewProjectLink /> : <AddServerLink />)}
                emptyHint={projectsEmptyHint(data.isAdmin, hasCompute)}
            />
            <ActivitySections data={data} hasApps={apps.length > 0} stateOf={stateOf} statusOf={statusOf} />
        </>
    );
}

/** Recent Deployments beside where they run and how busy; each shows only when it has something to say. */
function ActivitySections({
    data,
    hasApps,
    stateOf,
    statusOf,
}: {
    data: OverviewData;
    hasApps: boolean;
    stateOf: (appId: string) => AppState;
    statusOf: (appId: string) => DeploymentStatus | undefined;
}) {
    const showCompute = data.isAdmin && data.computes.length > 0;
    const busiest = data.busiestApps?.length ? data.busiestApps : undefined;
    if (!hasApps && !showCompute && !busiest) return null;
    const recent = hasApps && <RecentDeploymentsSection deployments={data.deployments} />;
    if (!showCompute && !busiest) return <div className="section">{recent}</div>;
    return (
        <div className={cn("section", hasApps && "split")}>
            {recent}
            <aside aria-label="Compute and usage" className="split-side min-w-0">
                {showCompute && <ComputeSection computes={data.computes} />}
                {busiest && <BusiestAppsSection apps={busiest} stateOf={stateOf} statusOf={statusOf} />}
            </aside>
        </div>
    );
}

function projectsEmptyHint(isAdmin: boolean, hasCompute: boolean) {
    if (!isAdmin) return "Ask an owner or admin for access to a Project.";
    return hasCompute ? undefined : "Add a Compute to run them on first.";
}

type ContextPart = { key: string; node: React.ReactNode };

/**
 * The line under the answer: when the last deploy started (the Overview has no time one went live), then what else is
 * true right now.
 */
function overviewContext(
    data: OverviewData,
    counts: StateCounts,
    readOpenAlerts: number,
    stateOf: (appId: string) => AppState,
): ContextPart[] {
    const last = lastDeployment(data.deployments);
    const compute = data.isAdmin ? computeContext(data.computes) : undefined;
    const parts: (ContextPart | false | undefined)[] = [
        last && { key: "last", node: <RelativeTime at={last.createdAt} lead="Last deploy" /> },
        { key: "survived", node: survivedFailureLine(data.deployments, stateOf) },
        // Read Alerts leave Needs attention, but the line keeps saying they are not fixed.
        readOpenAlerts > 0 && { key: "read", node: <ReadAlertsLink count={readOpenAlerts} /> },
        counts.failed > 0 &&
            counts.busy > 0 && { key: "deploying", node: deployingLine(data.deployments, counts.busy) },
        counts.stopped > 0 && { key: "stopped", node: `${counts.stopped} stopped` },
        compute && {
            key: "compute",
            node: <span className={cn(compute.attention && "text-warn-text")}>{compute.text}</span>,
        },
    ];
    return parts.filter((part): part is ContextPart => Boolean(part && part.node));
}

function ReadAlertsLink({ count }: { count: number }) {
    return (
        <Tooltip>
            <TooltipTrigger asChild>
                <Link href="/alerts" className="read-open">
                    {count} read {count === 1 ? "Alert" : "Alerts"} still open
                </Link>
            </TooltipTrigger>
            <TooltipContent>
                Read, so {count === 1 ? "it" : "they"} left Needs attention
                <span className="tip-sub">{count === 1 ? "It stays" : "They stay"} open until resolved.</span>
            </TooltipContent>
        </Tooltip>
    );
}

const DAY_MS = 24 * 60 * 60_000;

/**
 * A deploy that failed in the last day while its App kept running its previous version: nothing is down, so it is
 * not in Needs attention, but it did not ship.
 */
function survivedFailureLine(deployments: OverviewDeployment[], stateOf: (appId: string) => AppState) {
    const survived = [...latestDeployments(deployments).values()].filter(
        ({ appId, status, createdAt }) =>
            status === FAILED_DEPLOYMENT &&
            stateOf(appId) === "running" &&
            Date.now() - new Date(createdAt).getTime() < DAY_MS,
    );
    if (survived.length === 0) return undefined;
    if (survived.length > 1)
        return `${survived.length} deploys failed in the last day, their previous versions still running`;
    return (
        <>
            <RelativeTime at={survived[0].createdAt} lead="1 deploy failed" />, its previous version still running
        </>
    );
}

/** "web in Staging is deploying", or "3 deploying". */
function deployingLine(deployments: OverviewDeployment[], busy: number) {
    const active = deployments.find(({ status }) => ACTIVE_DEPLOYMENT.has(status));
    if (busy === 1 && active) return `${active.appName} in ${environmentLabel(active.environmentName)} is deploying`;
    return `${busy} deploying`;
}

const ACTIVE_DEPLOYMENT: ReadonlySet<string> = new Set<DeploymentRecordStatus>(["PENDING", "BUILDING", "DEPLOYING"]);

/**
 * The Compute's state in words: what needs attention, counted as the operator console counts it, or a single
 * Compute's high availability ("Frankfurt survives losing 1 Server").
 */
function computeContext(computes: OverviewData["computes"]) {
    const attention = computeFleetStatus(computes.map(({ status }) => ({ status, count: 1 }))).attentionLine;
    if (attention) return { text: attention, attention: true };
    const [only] = computes;
    return computes.length === 1 && only.resilience
        ? { text: `${only.name} ${only.resilience}`, attention: false }
        : undefined;
}

function AttentionSection({ items, onRead }: { items: AttentionItem[]; onRead: (alertIds: string[]) => void }) {
    return (
        <section aria-labelledby="overview-attention">
            <div className="section-head">
                <h2 id="overview-attention">Needs attention</h2>
                <span className="count">{items.length}</span>
                <div className="actions">
                    <Button variant="ghost" size="sm" asChild>
                        <Link href="/alerts">All Alerts</Link>
                    </Button>
                </div>
            </div>
            <div className="list-group">
                <MoreRows
                    limit={ATTENTION_ROWS}
                    rows={items.map((item, index) => (
                        <AttentionRow
                            key={item.id}
                            item={item}
                            primary={index === 0}
                            onRead={item.alertIds.length > 0 ? () => onRead(item.alertIds) : undefined}
                        />
                    ))}
                />
            </div>
        </section>
    );
}

/**
 * One problem on one line: red for what fails, amber for what needs a look; what is wrong and where, what to do next,
 * since when, and the way to it. The worst problem's button is the page's one primary. An Alert's row can be marked
 * read, which takes it off the Overview until something new opens.
 */
function AttentionRow({ item, primary, onRead }: { item: AttentionItem; primary: boolean; onRead?: () => void }) {
    const [worst, ...others] = item.reasons;
    const { summary, technical } = splitDetail(item.detail ?? "");
    const { name, context } = subjectParts(item.subject);
    return (
        <div className="attn-row">
            {item.tone === "danger" ? (
                <IconCircleXFilled className="text-danger-text" aria-hidden="true" />
            ) : (
                <IconAlertTriangleFilled className="text-warn-text" aria-hidden="true" />
            )}
            <div className="min-w-0">
                {/* The "+N" sits outside the truncated line, so a long subject never hides it. */}
                <div className="what-line">
                    <div className="what">
                        {worst} ·{" "}
                        <Link href={item.href} className="hover:underline">
                            {name}
                            {context && (
                                <>
                                    {" "}
                                    <span className="muted">· {context}</span>
                                </>
                            )}
                        </Link>
                    </div>
                    {others.length > 0 && (
                        <Tooltip>
                            <TooltipTrigger asChild>
                                <button
                                    type="button"
                                    className="more-reasons focus-visible:focus-ring"
                                    aria-label={`${others.length} more: ${others.join(", ")}`}
                                >
                                    +{others.length}
                                </button>
                            </TooltipTrigger>
                            <TooltipContent>{others.join(", ")}</TooltipContent>
                        </Tooltip>
                    )}
                </div>
                {summary && (
                    <div className="next" title={summary}>
                        {summary}
                    </div>
                )}
                {technical && <TechnicalDetails className="pt-1">{technical}</TechnicalDetails>}
            </div>
            <div className="end">
                {item.at && <RelativeTime at={item.at} short className="time" />}
                <div className="actions">
                    {onRead && (
                        <Tooltip>
                            <TooltipTrigger asChild>
                                <Button variant="ghost" size="icon-sm" aria-label="Mark as read" onClick={onRead}>
                                    <IconCheck aria-hidden="true" />
                                </Button>
                            </TooltipTrigger>
                            <TooltipContent>
                                Mark as read
                                <span className="tip-sub">
                                    It leaves Needs attention and stays open until resolved.
                                </span>
                            </TooltipContent>
                        </Tooltip>
                    )}
                    <Button variant={primary ? "default" : "outline"} size="sm" asChild>
                        <Link href={item.logsHref ?? item.href}>{item.logsHref ? "View logs" : "Review"}</Link>
                    </Button>
                </div>
            </div>
        </div>
    );
}

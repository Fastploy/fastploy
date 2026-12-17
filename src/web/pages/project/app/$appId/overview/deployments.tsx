import {
    IconCheck as Check,
    IconCopyFilled as Copy,
    IconX as Cross,
    IconCircleCheckFilled as DoneMark,
    IconCircleXFilled as FailedMark,
    IconFileCodeFilled as FileCode,
    IconCircleCheckFilled as LiveMark,
    IconDotsFilled as More,
    IconRefresh as Redeploy,
    IconArrowBackUp as RollBack,
    IconPlayerStopFilled as Stop,
} from "@tabler/icons-react";
import { Fragment, useEffect, useMemo, useState } from "react";
import { toast } from "sonner";
import { appContracts } from "@/shared/contracts/app";
import { dateParts, formatRelativeTime, formatTimeSince } from "@/shared/format/date";
import { splitDetail } from "@/shared/model/alert.model";
import type { AppExtendedModel } from "@/shared/model/app-extended.model";
import type {
    DeploymentInfoModel,
    DeploymentStatus as DeploymentStatusName,
} from "@/shared/model/deployment-info.model";
import { RolePermissionEnum } from "@/shared/model/role-extended.model";
import { describeStatus } from "@/shared/status/registry";
import { deploymentPath } from "@/shared/utils/dashboard-paths.utils";
import { isGitSource } from "@/shared/utils/git-source.utils";
import BuildLogsStreamed from "@/web/components/custom/build-logs-streamed";
import EmptyState from "@/web/components/custom/empty-state";
import { useLoadMore } from "@/web/components/custom/list-limit";
import { ProductIcon } from "@/web/components/custom/product-icons";
import { RelativeTime } from "@/web/components/custom/relative-time";
import { TechnicalDetails } from "@/web/components/custom/technical-details";
import { Alert, AlertDescription, AlertTitle } from "@/web/components/ui/alert";
import { Button } from "@/web/components/ui/button";
import {
    DropdownMenu,
    DropdownMenuContent,
    DropdownMenuItem,
    DropdownMenuTrigger,
} from "@/web/components/ui/dropdown-menu";
import { Link } from "@/web/components/ui/link";
import { Loader } from "@/web/components/ui/loader";
import { SegmentedControl, SegmentedControlItem } from "@/web/components/ui/segmented-control";
import { SkeletonRows } from "@/web/components/ui/skeleton";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/web/components/ui/tooltip";
import { useApiQuery } from "@/web/lib/api/use-api";
import { useDateFormat } from "@/web/lib/hooks/use-date-format";
import { useElapsedSeconds } from "@/web/lib/hooks/use-elapsed-seconds";
import { useSearchParams } from "@/web/lib/hooks/use-search-params";
import { useCanvasPanel } from "@/web/lib/states/canvas-panel.context";
import { useAppStatus } from "@/web/lib/states/zustand.states";
import { Actions } from "@/web/lib/utils/actions.utils";
import { confirmingNote } from "@/web/lib/utils/app-replicas.utils";
import { deploymentLogsHref } from "@/web/lib/utils/deployment-links.utils";
import { cn } from "@/web/lib/utils/utils";
import { dayLabel, groupByDay } from "@/web/pages/deployments/deployment-history.utils";
import { type AppDeploy, useAppDeploy } from "../app-action-buttons";
import { Actor, TriggerIcon } from "./deployment-parts";
import {
    ACTIVE,
    BUILD_METHOD_IN_ROW,
    type DeployStep,
    deploymentOrigin,
    deploymentSourceId,
    deploymentTiming,
    deploymentTitle,
    findQuietBuild,
    getDeploySteps,
    rollbackUnavailable,
    withLinkedDeployment,
} from "./deployments.utils";
import { useDeploymentHistory, useRollBack } from "./use-deployment-history";

/** Rolling back to one Deployment, or why it can't be. */
type RollBackAction = { unavailable?: string; run: () => void };

/**
 * An App's deploys as a timeline. The one in progress sits open at the top with its steps and a
 * live log; older deploys are one line each and open in place. Logs never leave this tab: a log is
 * read here, and the canvas panel widens for a long one.
 */
export default function BuildsTab({ app, role }: { app: AppExtendedModel; role: RolePermissionEnum }) {
    const panel = useCanvasPanel();
    const canWrite = role === RolePermissionEnum.READWRITE;
    const history = useDeploymentHistory(app.id);
    const { logsParam, expandedId, toggle } = useOpenDeployment(history.activeId);
    const rollBackTo = useRollBack(app, history.refresh, history.deployments, (deploymentId) =>
        deploymentLogsHref({ ...app, appId: app.id, deploymentId }),
    );
    useEffect(() => () => panel?.setExpanded(false), [panel?.setExpanded]);

    // biome-ignore lint/correctness/useExhaustiveDependencies: a new link starts a new clock.
    const linkedAt = useMemo(() => new Date(), [logsParam]);
    const deployments = withLinkedDeployment(history.deployments, logsParam, linkedAt);
    const quietBuild = canWrite ? findQuietBuild(history.deployments) : undefined;
    const redeploy = useAppDeploy(app);
    const [filter, setFilter] = useState<Filter>("all");

    return (
        <section aria-label="Deployments">
            <DeploymentsToolbar
                app={app}
                filter={history.deployments?.length ? filter : undefined}
                onFilter={setFilter}
            />

            {quietBuild && (
                <QuietBuildAlert
                    build={quietBuild}
                    logOpen={expandedId === quietBuild.deploymentId}
                    onOpenLog={() => toggle(quietBuild.deploymentId)}
                />
            )}

            <DeploymentHistory
                app={app}
                error={history.error}
                deployments={filtered(deployments, filter)}
                history={history.deployments}
                onRetry={Actions.handler(history.refresh)}
                expandedId={expandedId}
                logHeight={panel?.expanded ? "h-[calc(100dvh-22rem)]" : "h-[420px]"}
                onToggle={toggle}
                onRollBack={canWrite ? Actions.handler(rollBackTo) : undefined}
                onRedeploy={canWrite ? redeploy : undefined}
            />
        </section>
    );
}

type Filter = "all" | "failed";

function filtered<T extends { status: string }>(deployments: T[] | undefined, filter: Filter) {
    return filter === "failed" ? deployments?.filter(({ status }) => status === "ERROR") : deployments;
}

/** The filter, and what a rollback or redeploy does here; the panel's head widens it for a long log. */
function DeploymentsToolbar({
    app,
    filter,
    onFilter,
}: {
    app: AppExtendedModel;
    filter?: Filter;
    onFilter: (filter: Filter) => void;
}) {
    return (
        <div className="toolbar">
            {filter && <DeploymentFilter value={filter} onChange={onFilter} />}
            <span className="ml-auto text-copy-12 text-muted-foreground">
                {app.appType === "APP"
                    ? "Roll back reuses the image; nothing is rebuilt"
                    : "A settings change deploys it again"}
            </span>
        </div>
    );
}

/** All of the App's Deployments, or only the ones that failed. */
function DeploymentFilter({ value, onChange }: { value: Filter; onChange: (filter: Filter) => void }) {
    return (
        <SegmentedControl
            aria-label="Show Deployments"
            className="sm"
            value={value}
            onValueChange={(filter) => onChange(filter as Filter)}
        >
            <SegmentedControlItem value="all">All</SegmentedControlItem>
            <SegmentedControlItem value="failed">Failed</SegmentedControlItem>
        </SegmentedControl>
    );
}

/**
 * ?logs=<deploymentId> opens that deploy. Deploy actions link here, so it opens before the history
 * lists it. An empty string means the reader closed everything on purpose; without the parameter
 * the active deploy is open.
 */
function useOpenDeployment(activeId: string | undefined) {
    const logsParam = useSearchParams().get("logs");
    const [openId, setOpenId] = useState<string | undefined>(logsParam ?? undefined);
    useEffect(() => {
        if (logsParam) setOpenId(logsParam);
    }, [logsParam]);
    const expandedId = openId === undefined ? activeId : openId || undefined;
    const toggle = (deploymentId: string) => {
        const next = expandedId === deploymentId ? "" : deploymentId;
        setOpenId(next);
        // History API, like the tabs: opening a deploy needs no server round trip.
        const url = new URL(window.location.href);
        if (next) url.searchParams.set("logs", next);
        else url.searchParams.delete("logs");
        window.history.replaceState(null, "", `${url.pathname}${url.search}${url.hash}`);
    };
    return { logsParam, expandedId, toggle };
}

function QuietBuildAlert({
    build,
    logOpen,
    onOpenLog,
}: {
    build: DeploymentInfoModel;
    logOpen: boolean;
    onOpenLog: () => void;
}) {
    return (
        <Alert variant="warning">
            <AlertTitle>This Build has been running for {formatTimeSince(build.createdAt)}</AlertTitle>
            <AlertDescription className="flex flex-wrap items-center justify-between gap-3">
                <span>Most Builds finish sooner. Check its log, or cancel the deployment and deploy again.</span>
                {!logOpen && (
                    <Button type="button" variant="outline" size="sm" onClick={onOpenLog}>
                        Open log
                    </Button>
                )}
            </AlertDescription>
        </Alert>
    );
}

function DeploymentHistory({
    app,
    error,
    deployments,
    history,
    onRetry,
    expandedId,
    logHeight,
    onToggle,
    onRollBack,
    onRedeploy,
}: {
    app: AppExtendedModel;
    error?: string;
    deployments?: DeploymentInfoModel[];
    /** The history as the server lists it, without the row a link adds while its Deployment is being written. */
    history?: DeploymentInfoModel[];
    onRetry: () => void;
    expandedId?: string;
    logHeight: string;
    onToggle: (deploymentId: string) => void;
    onRollBack?: (item: DeploymentInfoModel) => void;
    onRedeploy?: AppDeploy;
}) {
    const { formatDate } = useDateFormat();
    // A Deployment opened by its link shows on whichever page it is.
    const paged = useLoadMore(deployments ?? [], { reveal: (item) => item.deploymentId === expandedId });
    if (error) {
        return (
            <Alert variant="destructive">
                <AlertTitle>Couldn't load Deployments</AlertTitle>
                <AlertDescription className="space-y-3">
                    <p>{error}</p>
                    <Button type="button" variant="outline" onClick={onRetry}>
                        Retry
                    </Button>
                </AlertDescription>
            </Alert>
        );
    }
    if (!deployments) return <SkeletonRows label="Loading deployments" />;
    if (deployments.length === 0) {
        if (history?.length) return <p className="text-copy-13 text-muted-foreground">No failed Deployments.</p>;
        return (
            <EmptyState
                size="sm"
                icon={ProductIcon.deployment}
                title="No deployments yet"
                description="Deploy this App to see it here."
            />
        );
    }
    const listed = history ?? deployments;
    const runningId = listed.find(({ status }) => status === "DEPLOYED")?.deploymentId;
    const latestId = listed[0]?.deploymentId;
    const now = new Date();
    const days = groupByDay(paged.items, (date) => dayLabel(date, now, formatDate));
    return (
        <div className="pdep-days">
            {days.map(({ day, rows }) => (
                <Fragment key={day}>
                    <h4 className="day-label">{day}</h4>
                    <ol className="list-group" aria-label={`Deployments of ${day}`}>
                        {rows.map((item) => (
                            <DeploymentItem
                                key={item.deploymentId}
                                app={app}
                                item={item}
                                expanded={item.deploymentId === expandedId}
                                isRunning={item.deploymentId === runningId}
                                logHeight={logHeight}
                                onToggle={() => onToggle(item.deploymentId)}
                                rollBack={
                                    onRollBack && {
                                        unavailable: rollbackUnavailable(item, listed),
                                        run: () => onRollBack(item),
                                    }
                                }
                                onRedeploy={item.deploymentId === latestId ? onRedeploy : undefined}
                            />
                        ))}
                    </ol>
                </Fragment>
            ))}
            {paged.foot}
        </div>
    );
}

type DeploymentItemProps = {
    app: AppExtendedModel;
    item: DeploymentInfoModel;
    expanded: boolean;
    isRunning: boolean;
    logHeight: string;
    onToggle: () => void;
    /** Only for someone who may deploy the App. */
    rollBack?: RollBackAction;
    /** The latest Deployment's: deploying the App again. */
    onRedeploy?: AppDeploy;
};

/**
 * One Deployment on one line: its mark, what it ran and why it failed, its commit, what started it, how long its
 * Build took and when. The whole row opens its steps and log in place; its actions show on hover.
 */
function DeploymentItem({
    app,
    item,
    expanded,
    isRunning,
    logHeight,
    onToggle,
    rollBack,
    onRedeploy,
}: DeploymentItemProps) {
    const active = ACTIVE.has(item.status);
    const elapsed = useElapsedSeconds(item.createdAt, active);
    const title = deploymentTitle(item, app);
    const origin = deploymentOrigin(item, app.gitBranch);
    // Who started it is the avatar beside it, so the trigger says only how.
    const how = deploymentOrigin({ ...item, triggeredBy: undefined }, app.gitBranch);
    return (
        <li className="pdep-item" data-open={expanded || undefined}>
            <div className="pdep">
                <DeploymentGlyph item={item} live={isRunning} />
                <button
                    type="button"
                    className="msg"
                    onClick={onToggle}
                    aria-expanded={expanded}
                    aria-label={deploymentLabel(item, app)}
                >
                    <span title={item.image ?? title}>{title}</span>
                    <FailureReason item={item} />
                </button>
                <span className="sha">{deploymentSourceId(item)}</span>
                <span className="who">{item.triggeredBy && <Actor name={item.triggeredBy} />}</span>
                <span className="trig" title={origin}>
                    {how && <TriggerIcon trigger={item.trigger} />}
                    <span>{how}</span>
                </span>
                {/* An open deploy shows its clock and Build time on its steps; the row's would say it again. */}
                <DeploymentDuration item={item} active={active} elapsed={expanded ? undefined : elapsed} />
                <span className="when">
                    <DeploymentTime at={item.createdAt} />
                </span>
                <RowActions
                    item={item}
                    active={active}
                    expanded={expanded}
                    onToggle={onToggle}
                    rollBack={rollBack}
                    onRedeploy={onRedeploy}
                />
                <span className="row-end">
                    <DeploymentMenu deploymentId={item.deploymentId} rollBack={rollBack} />
                </span>
            </div>

            {expanded && (
                <DeploymentDetails app={app} item={item} elapsed={elapsed} logHeight={logHeight} rollBack={rollBack} />
            )}
        </li>
    );
}

/** A short name for the row's toggle: the commit, or the image; the title stays on screen. */
function deploymentLabel(item: DeploymentInfoModel, app: AppExtendedModel) {
    const source = (!item.image && item.gitCommit?.slice(0, 7)) || deploymentTitle(item, app);
    return `Deploy ${source}, ${describeStatus("deployment", item.status).label}, ${formatRelativeTime(new Date(item.createdAt))}`;
}

/**
 * The row's mark: the loader while it runs, a green check for the one serving, a quiet one for one since replaced,
 * a red cross for a failure, a stop for a cancel. Its word is the mark's tooltip and what a screen reader reads.
 */
function DeploymentGlyph({ item, live }: { item: DeploymentInfoModel; live: boolean }) {
    const word = live ? "Live" : describeStatus("deployment", item.status).label;
    return (
        <span className="glyph" title={word}>
            <DeploymentMark status={item.status} live={live} />
            <span className="sr-only">{word}</span>
        </span>
    );
}

function DeploymentMark({ status, live }: { status: DeploymentStatusName; live: boolean }) {
    if (ACTIVE.has(status)) return <Loader size="sm" />;
    if (live) return <LiveMark aria-hidden="true" className="text-success" />;
    if (status === "ERROR") return <FailedMark aria-hidden="true" className="text-danger" />;
    if (status === "CANCELLED") return <Stop aria-hidden="true" className="text-tertiary" />;
    return <DoneMark aria-hidden="true" className="text-tertiary" />;
}

/** How long it has run, in the warning colour while it deploys, or how long its Build took, as its title says. */
function DeploymentDuration({
    item,
    active,
    elapsed,
}: {
    item: DeploymentInfoModel;
    active: boolean;
    elapsed?: number;
}) {
    const timing = deploymentTiming(item, active, elapsed);
    return (
        <span className={cn("dur", active && "warn-text")} title={!active && timing ? `Built in ${timing}` : undefined}>
            {timing}
        </span>
    );
}

/** Today's as an age ("26m"), an earlier day's as its time, since the day's label above says which day. */
function DeploymentTime({ at }: { at: Date }) {
    const { formatDate, formatDateTime, timeZone } = useDateFormat();
    const date = new Date(at);
    if (formatDate(date) === formatDate(new Date())) return <RelativeTime at={date} short />;
    const parts = dateParts(date, timeZone);
    return (
        <time dateTime={date.toISOString()} title={formatDateTime(date)}>
            {parts ? `${parts.hour}:${parts.minute}` : ""}
        </time>
    );
}

/**
 * On hover: the log in place, the Deployment's own page, and deploying again. The latest Deployment redeploys; an
 * earlier one rolls back to it, which reuses its image. Cancelling one under way is the header's.
 */
function RowActions({
    item,
    active,
    expanded,
    onToggle,
    rollBack,
    onRedeploy,
}: {
    item: DeploymentInfoModel;
    active: boolean;
    expanded: boolean;
    onToggle: () => void;
    rollBack?: RollBackAction;
    onRedeploy?: AppDeploy;
}) {
    const again = !active && (onRedeploy || (rollBack && !rollBack.unavailable));
    return (
        <span className="row-actions">
            <Button type="button" variant="outline" size="xs" onClick={onToggle}>
                {expanded ? "Hide log" : "Logs"}
            </Button>
            <Button asChild variant="outline" size="xs">
                <Link href={deploymentPath(item.deploymentId)}>Open</Link>
            </Button>
            {again && onRedeploy && (
                <Button type="button" variant="outline" size="xs" onClick={onRedeploy.run}>
                    <Redeploy /> {onRedeploy.label}
                </Button>
            )}
            {again && !onRedeploy && rollBack && (
                <Button
                    type="button"
                    variant="outline"
                    size="xs"
                    onClick={rollBack.run}
                    title={`Roll back to ${deploymentSourceId(item) ?? "this Deployment"}`}
                >
                    <RollBack /> Roll back
                </Button>
            )}
        </span>
    );
}

/** Why a failed deploy failed, or who cancelled it: one line in the list, all of it once the deploy is open. */
function FailureReason({ item, full = false }: { item: DeploymentInfoModel; full?: boolean }) {
    if (item.status === "CANCELLED")
        return <span className="why">{item.cancelledBy ? `Cancelled by ${item.cancelledBy}` : "Cancelled"}</span>;
    if (item.status !== "ERROR" || !item.errorMessage) return null;
    // Later lines hold what the Compute said, folded under "Technical details".
    const { summary, technical } = splitDetail(item.errorMessage);
    if (full)
        return (
            <div className="space-y-1">
                <p className="text-copy-14 text-danger">{summary}</p>
                {technical && <TechnicalDetails>{technical}</TechnicalDetails>}
            </div>
        );
    return (
        <span className="why danger-text" title={summary}>
            {summary}
        </span>
    );
}

function DeploymentMenu({ deploymentId, rollBack }: { deploymentId: string; rollBack?: RollBackAction }) {
    const copyId = async () => {
        await navigator.clipboard.writeText(deploymentId);
        toast.success("Deployment ID copied");
    };
    return (
        <DropdownMenu modal={false}>
            <DropdownMenuTrigger asChild>
                <Button variant="ghost" size="icon" aria-label="Deployment options">
                    <More />
                </Button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end" className="w-56">
                {rollBack && (
                    <DropdownMenuItem disabled={Boolean(rollBack.unavailable)} onSelect={rollBack.run}>
                        <RollBack />
                        <span>
                            <span className="block">Roll back to this Deployment</span>
                            {rollBack.unavailable && (
                                <span className="block text-copy-13 text-muted-foreground">{rollBack.unavailable}</span>
                            )}
                        </span>
                    </DropdownMenuItem>
                )}
                <DropdownMenuItem asChild>
                    <Link href={deploymentPath(deploymentId)}>
                        <ProductIcon.deployment /> Open Deployment
                    </Link>
                </DropdownMenuItem>
                <DropdownMenuItem onSelect={() => void copyId()}>
                    <Copy /> Copy deployment ID
                </DropdownMenuItem>
            </DropdownMenuContent>
        </DropdownMenu>
    );
}

/** An open deploy: its steps and its log. The running App's own output lives in Overview > Logs. */
function DeploymentDetails({
    app,
    item,
    elapsed,
    logHeight,
    rollBack,
}: {
    app: AppExtendedModel;
    item: DeploymentInfoModel;
    elapsed?: number;
    logHeight: string;
    rollBack?: RollBackAction;
}) {
    // An image deploy has nothing to build; its log is the deploy alone.
    const builds = isGitSource(app.sourceType);
    const note = useAppStatus((state) => {
        const live = state.appStatus.get(app.id);
        return live?.deploymentId === item.deploymentId ? confirmingNote(live) : undefined;
    });
    return (
        <div className="pdep-detail animate-in fade-in-0 duration-base">
            <DeploySteps steps={getDeploySteps(item, builds, elapsed, note)} />
            <FailureReason item={item} full />
            {rollBack && <RollBackButton rollBack={rollBack} />}
            <DeploymentFacts item={item} />
            {item.vault && (
                <p className="text-copy-13 text-muted-foreground">
                    Zeeli Vault version {item.vault.version} ({item.vault.projectName} / {item.vault.environmentName})
                </p>
            )}
            <FileSource appId={app.id} deploymentId={item.deploymentId} />
            <span className="block text-label-13 text-muted-foreground">
                {builds && !item.reusedImage ? "Build and deploy log" : "Deploy log"}
            </span>
            <div className={cn("flex min-h-0 flex-col", logHeight)}>
                <BuildLogsStreamed deploymentId={item.deploymentId} fullHeight />
            </div>
        </div>
    );
}

/** An open Deployment's commit or digest, how it was built and what started it, which its row only shortens. */
function DeploymentFacts({ item }: { item: DeploymentInfoModel }) {
    const source = deploymentSourceId(item);
    const facts = [source, item.buildMethod && BUILD_METHOD_IN_ROW[item.buildMethod]].filter(Boolean);
    if (facts.length === 0) return null;
    return <p className="text-copy-13 text-muted-foreground">{facts.join(" · ")}</p>;
}

/** An open Deployment's Roll back, with the reason beside it when it can't be. */
function RollBackButton({ rollBack }: { rollBack: RollBackAction }) {
    return (
        <div className="flex flex-wrap items-center gap-3">
            <Button
                type="button"
                variant="outline"
                size="sm"
                disabled={Boolean(rollBack.unavailable)}
                onClick={rollBack.run}
            >
                <RollBack /> Roll back to this Deployment
            </Button>
            {rollBack.unavailable && <span className="text-copy-13 text-muted-foreground">{rollBack.unavailable}</span>}
        </div>
    );
}

/**
 * For an App a fastploy.yaml declares: which keys of its service block this Deployment's settings came from, and
 * a link to that block in the file at the commit that applied them.
 */
function FileSource({ appId, deploymentId }: { appId: string; deploymentId: string }) {
    const { data: source } = useApiQuery(appContracts.getDeploymentFileSource, { params: { appId, deploymentId } });
    if (!source) return null;
    const keys = source.keys.length > 0 ? `: ${source.keys.join(", ")}` : "";
    const where = source.commit ? `${source.path} at ${source.commit.slice(0, 7)}` : source.path;
    return (
        <p className="flex min-w-0 items-center gap-2 text-copy-13 text-muted-foreground">
            <FileCode aria-hidden="true" className="size-3.5 shrink-0" />
            <span className="min-w-0 truncate">
                Settings of {source.service} from{" "}
                {source.url ? (
                    <a
                        href={source.url}
                        target="_blank"
                        rel="noreferrer"
                        className="text-foreground underline-offset-4 hover:underline"
                    >
                        {where}
                    </a>
                ) : (
                    where
                )}
                {keys}
            </span>
        </p>
    );
}

function DeploySteps({ steps }: { steps: DeployStep[] }) {
    const note = steps.find((step) => step.note)?.note;
    return (
        <div className="space-y-2">
            <ol className="flex items-center" aria-label="Deploy steps">
                {steps.map((step, index) => (
                    <li key={step.id} className="flex min-w-0 flex-1 items-center gap-2 last:flex-none">
                        <StepMarker state={step.state} number={index + 1} />
                        <span className="min-w-0">
                            <span
                                className={cn(
                                    "block truncate text-label-13",
                                    step.state === "todo" ? "text-muted-foreground" : "text-foreground",
                                )}
                            >
                                {step.label}
                                <span className="sr-only">, {step.state === "todo" ? "not started" : step.state}</span>
                            </span>
                            {step.detail && (
                                <span
                                    className={cn(
                                        "block text-label-12 tabular-nums",
                                        step.state === "failed" ? "text-danger" : "text-muted-foreground",
                                    )}
                                >
                                    {step.detail}
                                </span>
                            )}
                        </span>
                        {index < steps.length - 1 && (
                            <span
                                aria-hidden="true"
                                className={cn("mx-2 h-px min-w-4 flex-1", step.passed ? "bg-success/40" : "bg-border")}
                            />
                        )}
                    </li>
                ))}
            </ol>
            {note && <p className="text-copy-13 text-muted-foreground">{note}</p>}
        </div>
    );
}

const markerClasses: Record<DeployStep["state"], string> = {
    done: "border-success/40 bg-success/15 text-success",
    current: "border-info/50 bg-info/10 text-info",
    failed: "border-danger/50 bg-danger/10 text-danger",
    cancelled: "text-muted-foreground",
    todo: "text-muted-foreground",
};

function StepMarker({ state, number }: { state: DeployStep["state"]; number: number }) {
    const content = {
        done: <Check className="size-3" />,
        failed: <Cross className="size-3" />,
        cancelled: <Cross className="size-3" />,
        current: <span className="size-1.5 animate-pulse rounded-full bg-current" />,
        todo: number,
    }[state];
    return (
        <span
            className={cn(
                "flex size-5 shrink-0 items-center justify-center rounded-full border text-label-12",
                markerClasses[state],
            )}
            aria-hidden="true"
        >
            {content}
        </span>
    );
}

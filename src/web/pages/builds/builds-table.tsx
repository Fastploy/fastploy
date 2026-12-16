import {
    IconCircleCheckFilled,
    IconCircleXFilled,
    IconDots,
    IconFileText,
    IconPlayerStop,
    IconSitemap,
} from "@tabler/icons-react";
import { useEffect, useMemo, useState } from "react";
import { appContracts } from "@/shared/contracts/app";
import { formatDuration } from "@/shared/format/date";
import { environmentLabel } from "@/shared/format/environment";
import type { GlobalBuildJobModel } from "@/shared/model/global-build-job.model";
import { appPath } from "@/shared/utils/dashboard-paths.utils";
import EmptyState from "@/web/components/custom/empty-state";
import { ErrorBlock } from "@/web/components/custom/error-block";
import { ProductIcon } from "@/web/components/custom/product-icons";
import { RelativeTime } from "@/web/components/custom/relative-time";
import { Button } from "@/web/components/ui/button";
import {
    DropdownMenu,
    DropdownMenuContent,
    DropdownMenuItem,
    DropdownMenuTrigger,
} from "@/web/components/ui/dropdown-menu";
import { Link } from "@/web/components/ui/link";
import { LIST_ROW_LINK } from "@/web/components/ui/list-row";
import { Loader } from "@/web/components/ui/loader";
import { Skeleton } from "@/web/components/ui/skeleton";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/web/components/ui/tooltip";
import { presentFailure } from "@/web/lib/api/problem-ui";
import { useApiMutation, useApiQuery } from "@/web/lib/api/use-api";
import { usePermissions } from "@/web/lib/permissions/use-permissions";
import { useConfirmDialog, useDeploymentActivity } from "@/web/lib/states/zustand.states";
import { Actions } from "@/web/lib/utils/actions.utils";
import { Toast } from "@/web/lib/utils/toast.utils";
import { type Filters, filterBuilds, isFiltered } from "../deployments/deployments-filters";
import { BuildLogsDialog } from "./build-logs-dialog";

/** Builds show 25 at a time, as the design pages its list. */
const BUILDS_PAGE = 25;
const SKELETON_ROWS = ["a", "b", "c", "d"];

function buildDuration(item: GlobalBuildJobModel) {
    if (item.status === "UNKNOWN") return "—";
    const start = new Date(item.startTime).getTime();
    const end = item.completionTime ? new Date(item.completionTime).getTime() : Date.now();
    return formatDuration((end - start) / 1000);
}

/** Failed as its row says it: the build, or the deploy of what it built. */
const isFailed = (build: GlobalBuildJobModel) => build.status === "FAILED" || Boolean(build.deploymentFailed);
const isRunning = (build: GlobalBuildJobModel) => build.status === "RUNNING" || build.status === "PENDING";

function buildKpis(builds: GlobalBuildJobModel[], now = Date.now()) {
    const dayAgo = now - 24 * 60 * 60 * 1000;
    const weekAgo = now - 7 * 24 * 60 * 60 * 1000;
    const startedSince = (build: GlobalBuildJobModel, since: number) => new Date(build.startTime).getTime() >= since;

    const inProgress = builds.filter(isRunning).length;
    const failed24h = builds.filter((build) => isFailed(build) && startedSince(build, dayAgo));
    const finished7d = builds.filter(
        (build) => (build.status === "SUCCEEDED" || isFailed(build)) && startedSince(build, weekAgo),
    );
    const built7d = finished7d.filter((build) => !isFailed(build)).length;
    const builtRate7d = finished7d.length > 0 ? Math.round((built7d / finished7d.length) * 100) : undefined;

    return {
        inProgress,
        failed24h: failed24h.length,
        failedApps: [...new Set(failed24h.map(({ appName }) => appName))],
        builtRate7d,
        finished7d: finished7d.length,
    };
}

/** The three build metrics, over the Builds of the Project and Environment picked; the search narrows only the list. */
function BuildsSummary({ kpis }: { kpis: ReturnType<typeof buildKpis> }) {
    return (
        <section className="stats three build-stats" aria-label="Build metrics">
            <div className="stat">
                <span className="stat-label">In progress</span>
                <span className="stat-value">{kpis.inProgress}</span>
                <span className="stat-ctx">Queued or building</span>
            </div>
            <div className="stat">
                <span className="stat-label">Failed in last 24 hours</span>
                <span className="stat-value">{kpis.failed24h}</span>
                <span className="stat-ctx truncate">{kpis.failedApps.join(", ") || "None"}</span>
            </div>
            <div className="stat">
                <span className="stat-label">Built in last 7 days</span>
                <span className="stat-value">
                    {kpis.builtRate7d === undefined ? (
                        "—"
                    ) : (
                        <>
                            {kpis.builtRate7d}
                            <small>%</small>
                        </>
                    )}
                </span>
                <span className="stat-ctx">{kpis.finished7d > 0 ? `of ${kpis.finished7d}` : "No builds finished"}</span>
            </div>
        </section>
    );
}

/** The builds list only tells Dockerfile builds from automatic ones. */
const methodLabel = (item: GlobalBuildJobModel) => (item.buildMethod === "DOCKERFILE" ? "Dockerfile" : "Automatic");

/** A Build's state, as the product's words say it: Queued, Building, Built or Failed. */
function BuildState({ item }: { item: GlobalBuildJobModel }) {
    const failed = isFailed(item);
    const [glyph, word, tip] = isRunning(item)
        ? [<Loader key="l" />, item.status === "PENDING" ? "Queued" : "Building", undefined]
        : failed
          ? [
                <IconCircleXFilled key="x" className="text-danger-text" aria-hidden />,
                "Failed",
                item.status === "FAILED" ? undefined : "Built, then its Deployment failed",
            ]
          : item.status === "SUCCEEDED"
            ? [<IconCircleCheckFilled key="c" className="text-ok-text" aria-hidden />, "Built", undefined]
            : [<span key="u" className="dot off" />, "Unknown", undefined];
    const state = (
        <span className="bstat">
            {glyph}
            {word}
        </span>
    );
    if (!tip) return state;
    return (
        <Tooltip>
            <TooltipTrigger asChild>
                {/* A button, so why it failed is in reach of the keyboard as of the pointer. */}
                <button type="button" className="bstat relative z-raised rounded-sm focus-visible:focus-ring">
                    {glyph}
                    {word}
                </button>
            </TooltipTrigger>
            <TooltipContent>{tip}</TooltipContent>
        </Tooltip>
    );
}

function BuildRow({
    item,
    canStop,
    onStop,
    onLogs,
}: {
    item: GlobalBuildJobModel;
    canStop: boolean;
    onStop: () => Promise<unknown>;
    onLogs: () => void;
}) {
    return (
        <li className="bq">
            <span className="who-app">
                <span className="mark sm">
                    <ProductIcon.app aria-hidden />
                </span>
                <span className="stack-2">
                    {item.orphaned ? (
                        <span title={item.appId}>Deleted App</span>
                    ) : (
                        <Link href={appPath(item)} className={LIST_ROW_LINK}>
                            {item.appName}
                        </Link>
                    )}
                    <span
                        title={`${item.projectName} · ${environmentLabel(item.environmentName)} · ${item.computeName}`}
                    >
                        {item.projectName} · {environmentLabel(item.environmentName)}
                    </span>
                </span>
            </span>
            <BuildState item={item} />
            <span className="commit">
                <span className="mono" title={item.gitCommit}>
                    {item.gitCommit.slice(0, 7)}
                </span>
                {item.gitCommitMessage && (
                    <span className="truncate" title={item.gitCommitMessage}>
                        {item.gitCommitMessage.split("\n")[0]}
                    </span>
                )}
            </span>
            <span className="meta method">{methodLabel(item)}</span>
            <RelativeTime at={item.startTime} short className="meta" />
            <span className="meta num">{buildDuration(item)}</span>
            <span className="row-actions">
                <span className="row-inline">
                    {item.deploymentId && (
                        <Button size="xs" variant="outline" onClick={onLogs}>
                            Logs
                        </Button>
                    )}
                    {canStop && (
                        <Button size="xs" variant="destructive" onClick={Actions.handler(onStop)}>
                            Stop
                        </Button>
                    )}
                </span>
                {/* On touch screens and phones the buttons give way to this menu, which holds them all. */}
                <DropdownMenu>
                    <DropdownMenuTrigger asChild>
                        <Button
                            variant="ghost"
                            size="icon"
                            className="xs row-more"
                            aria-label={`More for ${item.orphaned ? "Deleted App" : item.appName}`}
                        >
                            <IconDots />
                        </Button>
                    </DropdownMenuTrigger>
                    <DropdownMenuContent align="end">
                        {item.deploymentId && (
                            <DropdownMenuItem onSelect={onLogs}>
                                <IconFileText />
                                Logs
                            </DropdownMenuItem>
                        )}
                        {canStop && (
                            <DropdownMenuItem tone="destructive" onSelect={Actions.handler(onStop)}>
                                <IconPlayerStop />
                                Stop build
                            </DropdownMenuItem>
                        )}
                        {!item.orphaned && (
                            <DropdownMenuItem asChild>
                                <Link href={appPath(item)}>
                                    <IconSitemap />
                                    Open App on canvas
                                </Link>
                            </DropdownMenuItem>
                        )}
                    </DropdownMenuContent>
                </DropdownMenu>
            </span>
        </li>
    );
}

function BuildsSkeleton() {
    return (
        <div role="status" aria-label="Loading Builds">
            <div className="stats three build-stats" aria-hidden>
                {["a", "b", "c"].map((stat) => (
                    <div key={stat} className="stat">
                        <Skeleton className="h-3 w-24" />
                        <Skeleton className="h-6 w-10" />
                        <Skeleton className="h-3 w-20" />
                    </div>
                ))}
            </div>
            <div className="list-group">
                {SKELETON_ROWS.map((row) => (
                    <div key={row} className="bq skel" aria-hidden>
                        <span className="who-app">
                            <Skeleton className="size-5.5" />
                            <Skeleton className="h-3 w-22" />
                        </span>
                        <Skeleton className="bstat h-3 w-14" />
                        <Skeleton className="commit h-3 w-3/5" />
                        <Skeleton className="meta method h-3 w-16" />
                        <Skeleton className="meta h-3 w-8" />
                        <Skeleton className="meta num h-3 w-10 justify-self-end" />
                    </div>
                ))}
            </div>
        </div>
    );
}

/** Asks before stopping a Build, then stops it; its Deployment is cancelled. */
function useStopBuild() {
    const openConfirmDialog = useConfirmDialog((state) => state.openConfirmDialog);
    const stopping = useApiMutation(appContracts.stopBuild, { problems: "caller" });
    return async (buildName: string) => {
        const confirm = await openConfirmDialog({
            title: "Stop this build?",
            description: "Its Deployment is cancelled. The previous version keeps running.",
            okButton: "Stop build",
        });
        if (confirm)
            await Toast.fromMutation(
                () => stopping.mutateAsync({ params: { buildId: buildName } }).then(() => true),
                "Build stopped",
                "Stopping build…",
            );
    };
}

/** Why no Build shows: the filters hide them all, or none ran yet. */
function BuildsEmpty({ filtered, onClear }: { filtered: boolean; onClear: () => void }) {
    if (filtered)
        return (
            <EmptyState
                icon={ProductIcon.build}
                title="No builds match"
                description="Nothing built with those filters."
                action={
                    <Button size="sm" variant="outline" onClick={onClear}>
                        Clear filters
                    </Button>
                }
            />
        );
    return (
        <EmptyState
            icon={ProductIcon.build}
            title="No builds yet"
            description="Deploy an App from Git and its Builds show here."
        />
    );
}

/** The Builds under the filters, 25 at a time. */
function BuildsList({ rows, onLogs }: { rows: GlobalBuildJobModel[]; onLogs: (build: GlobalBuildJobModel) => void }) {
    const { permissions } = usePermissions();
    const stopBuild = useStopBuild();
    const [shown, setShown] = useState(BUILDS_PAGE);
    return (
        <>
            <div className="list-group">
                <div className="bq head" aria-hidden>
                    <span>App</span>
                    <span>Status</span>
                    <span>Commit</span>
                    <span className="method">Method</span>
                    <span>Started</span>
                    <span className="num">Duration</span>
                </div>
                <ul aria-label="Builds">
                    {rows.slice(0, shown).map((item) => (
                        <BuildRow
                            key={item.name}
                            item={item}
                            canStop={isRunning(item) && permissions?.canWriteApp(item.appId, item.projectId) === true}
                            onStop={() => stopBuild(item.name)}
                            onLogs={() => onLogs(item)}
                        />
                    ))}
                </ul>
            </div>
            {rows.length > shown && (
                <div className="list-foot">
                    <span>
                        Showing {shown} of {rows.length}
                    </span>
                    <span className="grow" />
                    <Button size="sm" variant="outline" onClick={() => setShown(shown + BUILDS_PAGE)}>
                        Load more
                    </Button>
                </div>
            )}
        </>
    );
}

/** The Builds of the Apps the person may read, under the page's filters; a deploy starting or changing reads them again. */
export default function BuildsTable({ filters, onClear }: { filters: Filters; onClear: () => void }) {
    const [selectedBuildForLogs, setSelectedBuildForLogs] = useState<GlobalBuildJobModel | undefined>(undefined);
    // A deploy starting or changing status lists or updates a Build; other activity changes do not.
    const activityKey = useDeploymentActivity((state) =>
        state.activities.map(({ deploymentId, status }) => `${deploymentId}:${status}`).join(),
    );
    const { data, error, refetch } = useApiQuery(appContracts.listBuilds, {}, { refetchInterval: 30_000 });
    const builds = useMemo(() => data?.builds ?? [], [data]);
    const { projectId, environmentId } = filters;
    // The metrics follow the Project and Environment picked, as the list does; the search narrows only the list.
    const kpis = useMemo(
        () => buildKpis(filterBuilds(builds, { search: "", projectId, environmentId, state: "all" })),
        [builds, projectId, environmentId],
    );
    const rows = useMemo(() => filterBuilds(builds, filters), [builds, filters]);

    useEffect(() => {
        if (activityKey) void refetch();
    }, [activityKey, refetch]);

    if (!data && error)
        return (
            <div className="grid justify-items-start gap-3">
                <ErrorBlock presentation={presentFailure(error)} className="w-full" />
                <Button size="sm" variant="outline" onClick={() => void refetch()}>
                    Try again
                </Button>
            </div>
        );
    if (!data) return <BuildsSkeleton />;
    if (!data.available)
        return (
            <EmptyState icon={ProductIcon.build} title="Builds could not load" description="Refresh to try again." />
        );

    return (
        <>
            <BuildsSummary kpis={kpis} />
            {rows.length === 0 ? (
                <BuildsEmpty filtered={isFiltered(filters, { withState: false })} onClear={onClear} />
            ) : (
                <BuildsList rows={rows} onLogs={setSelectedBuildForLogs} />
            )}
            <BuildLogsDialog build={selectedBuildForLogs} onClose={() => setSelectedBuildForLogs(undefined)} />
        </>
    );
}

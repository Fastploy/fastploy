import { useEffect, useMemo, useState } from "react";
import { appContracts } from "@/shared/contracts/app";
import { formatDuration, formatRelativeTime } from "@/shared/format/date";
import type { GlobalBuildJobModel } from "@/shared/model/global-build-job.model";
import { appPath } from "@/shared/utils/dashboard-paths.utils";
import BuildStatusBadge from "@/web/components/custom/build-status-badge";
import { Kpi, KpiUnit } from "@/web/components/custom/kpi";
import { SimpleDataTable } from "@/web/components/custom/simple-data-table";
import { Button } from "@/web/components/ui/button";
import { useApiMutation, useApiQuery } from "@/web/lib/api/use-api";
import { useDateFormat } from "@/web/lib/hooks/use-date-format";
import { usePermissions } from "@/web/lib/permissions/use-permissions";
import { useConfirmDialog, useDeploymentActivity } from "@/web/lib/states/zustand.states";
import { Actions } from "@/web/lib/utils/actions.utils";
import { Toast } from "@/web/lib/utils/toast.utils";
import { SourceCell } from "../deployments/source-cell";
import { BuildLogsDialog } from "./build-logs-dialog";

function buildDuration(item: GlobalBuildJobModel) {
    if (item.status === "UNKNOWN") return "—";
    const start = new Date(item.startTime).getTime();
    const end = item.completionTime ? new Date(item.completionTime).getTime() : Date.now();
    return formatDuration((end - start) / 1000);
}

function buildContext(item: GlobalBuildJobModel) {
    return [item.projectName, item.environmentName].filter(Boolean).join(" · ");
}

/** Failed as its badge says it: the build, or the deploy of what it built. */
const isFailed = (build: GlobalBuildJobModel) => build.status === "FAILED" || Boolean(build.deploymentFailed);

function buildKpis(builds: GlobalBuildJobModel[]) {
    const now = Date.now();
    const dayAgo = now - 24 * 60 * 60 * 1000;
    const weekAgo = now - 7 * 24 * 60 * 60 * 1000;
    const startedSince = (build: GlobalBuildJobModel, since: number) => new Date(build.startTime).getTime() >= since;

    const inProgress = builds.filter((build) => build.status === "RUNNING" || build.status === "PENDING").length;
    const failed24h = builds.filter((build) => isFailed(build) && startedSince(build, dayAgo)).length;
    const finished7d = builds.filter(
        (build) => (build.status === "SUCCEEDED" || isFailed(build)) && startedSince(build, weekAgo),
    );
    const built7d = finished7d.filter((build) => !isFailed(build)).length;
    const builtRate7d = finished7d.length > 0 ? Math.round((built7d / finished7d.length) * 100) : undefined;

    return { inProgress, failed24h, builtRate7d, finished7d: finished7d.length };
}

function BuildsSummary({ kpis }: { kpis: ReturnType<typeof buildKpis> }) {
    return (
        <section className="grid grid-cols-2 gap-x-6 gap-y-6 md:grid-cols-4" aria-label="Build metrics">
            <Kpi label="In progress">{kpis.inProgress}</Kpi>
            <Kpi label="Failed, last 24 hours">{kpis.failed24h}</Kpi>
            <Kpi label="Built, last 7 days">
                {kpis.builtRate7d === undefined ? (
                    "—"
                ) : (
                    <>
                        {kpis.builtRate7d}%<KpiUnit>of {kpis.finished7d}</KpiUnit>
                    </>
                )}
            </Kpi>
        </section>
    );
}

/** The builds list only tells Dockerfile builds from automatic ones. */
const methodLabel = (item: GlobalBuildJobModel) => (item.buildMethod === "DOCKERFILE" ? "Dockerfile" : "Automatic");

function BuildAppCell({ item }: { item: GlobalBuildJobModel }) {
    if (item.orphaned)
        return (
            <span className="text-copy-13 text-muted-foreground" title={item.appId}>
                Deleted App
            </span>
        );
    return (
        <span className="block min-w-0 max-w-[260px]">
            <span className="block truncate text-heading-14">{item.appName}</span>
            <span
                className="block truncate text-copy-13 text-muted-foreground"
                title={[buildContext(item), item.computeName].filter(Boolean).join(" · ")}
            >
                {buildContext(item)}
            </span>
        </span>
    );
}

/** The Builds of the Apps the person may read; a deploy starting or changing status reads them again. */
export default function BuildsTable() {
    const { formatDateTime } = useDateFormat();
    const openConfirmDialog = useConfirmDialog((state) => state.openConfirmDialog);
    const { permissions } = usePermissions();
    const [selectedBuildForLogs, setSelectedBuildForLogs] = useState<GlobalBuildJobModel | undefined>(undefined);
    // A deploy starting or changing status lists or updates a Build; other activity changes do not.
    const activityKey = useDeploymentActivity((state) =>
        state.activities.map(({ deploymentId, status }) => `${deploymentId}:${status}`).join(),
    );
    const { data, refetch } = useApiQuery(appContracts.listBuilds, {}, { refetchInterval: 30_000 });
    const builds = useMemo(() => data?.builds ?? [], [data]);
    const buildsAvailable = data?.available ?? true;
    const stopping = useApiMutation(appContracts.stopBuild, { problems: "caller" });

    const kpis = useMemo(() => buildKpis(builds), [builds]);

    useEffect(() => {
        if (activityKey) void refetch();
    }, [activityKey, refetch]);

    const handleDeleteBuild = async (buildName: string) => {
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

    return (
        <>
            {buildsAvailable && <BuildsSummary kpis={kpis} />}
            <SimpleDataTable
                onItemClickLink={(item) => (item.orphaned ? undefined : appPath(item))}
                columns={[
                    ["appName", "App", true, (item) => <BuildAppCell item={item} />],
                    [
                        "status",
                        "Status",
                        true,
                        (item) => (
                            <BuildStatusBadge deploymentFailed={item.deploymentFailed}>{item.status}</BuildStatusBadge>
                        ),
                    ],
                    [
                        "gitCommitMessage",
                        "Commit",
                        true,
                        (item) => (
                            <SourceCell
                                value={item.gitCommit?.slice(0, 7)}
                                copyValue={item.gitCommit}
                                label="commit SHA"
                                detail={item.gitCommitMessage}
                            />
                        ),
                    ],
                    [
                        "buildMethod",
                        "Method",
                        false,
                        (item) => <span className="text-copy-13 text-muted-foreground">{methodLabel(item)}</span>,
                    ],
                    [
                        "startTime",
                        "Started",
                        true,
                        (item) => (
                            <span
                                className="whitespace-nowrap font-mono text-copy-13 tabular-nums text-muted-foreground"
                                title={formatDateTime(item.startTime)}
                            >
                                {formatRelativeTime(new Date(item.startTime))}
                            </span>
                        ),
                    ],
                    [
                        "completionTime",
                        "Duration",
                        true,
                        (item) => (
                            <span className="whitespace-nowrap font-mono text-copy-13 tabular-nums text-muted-foreground">
                                {buildDuration(item)}
                            </span>
                        ),
                    ],
                ]}
                data={builds}
                emptyTitle={buildsAvailable ? "No builds yet" : "Builds could not load"}
                emptyDescription={buildsAvailable ? undefined : "Refresh to try again."}
                actionCol={(item) => (
                    <div className="flex justify-end gap-2">
                        {/* Logs stays at the row's end, so it lines up whether or not Stop shows. */}
                        {(item.status === "RUNNING" || item.status === "PENDING") &&
                            permissions?.canWriteApp(item.appId, item.projectId) && (
                                <Button
                                    variant="destructive"
                                    size="sm"
                                    onClick={Actions.handler(() => handleDeleteBuild(item.name))}
                                >
                                    Stop
                                </Button>
                            )}
                        {item.deploymentId && (
                            <Button
                                variant="ghost"
                                size="sm"
                                className="text-muted-foreground hover:text-foreground"
                                onClick={() => setSelectedBuildForLogs(item)}
                            >
                                Logs
                            </Button>
                        )}
                    </div>
                )}
            />
            <BuildLogsDialog build={selectedBuildForLogs} onClose={() => setSelectedBuildForLogs(undefined)} />
        </>
    );
}

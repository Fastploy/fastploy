import { useEffect, useMemo, useState } from "react";
import { appContracts } from "@/shared/contracts/app";
import { deploymentTriggerZodModel } from "@/shared/model/deployment-info.model";
import EmptyState from "@/web/components/custom/empty-state";
import { ErrorBlock } from "@/web/components/custom/error-block";
import { ProductIcon } from "@/web/components/custom/product-icons";
import { Button } from "@/web/components/ui/button";
import { Loader } from "@/web/components/ui/loader";
import { Skeleton } from "@/web/components/ui/skeleton";
import { presentFailure } from "@/web/lib/api/problem-ui";
import { useApiInfiniteQuery } from "@/web/lib/api/use-api";
import { useDateFormat } from "@/web/lib/hooks/use-date-format";
import { usePermissions } from "@/web/lib/permissions/use-permissions";
import { deploymentOrigin } from "@/web/pages/project/app/$appId/overview/deployments.utils";
import { dayLabel, groupByDay, isRequestedRebuild } from "./deployment-history.utils";
import { DeploymentListItem, type DeploymentListRow } from "./deployment-row";
import { useDeployingApps, useDeploymentCommands } from "./deployment-row-actions";
import { deploymentsQuery, type Filters, isFiltered } from "./deployments-filters";
import { DEPLOYMENTS_PAGE_SIZE } from "./deployments-paging";

/** How long the search waits after the last key before it asks the API. */
const SEARCH_DELAY_MS = 250;
const SKELETON_ROWS = ["a", "b", "c", "d", "e"];

function listRow(entry: Omit<DeploymentListRow, "origin" | "rebuild">): DeploymentListRow {
    return {
        ...entry,
        // What started it, without who: the row's avatar says who.
        origin: deploymentOrigin({ trigger: deploymentTriggerZodModel.safeParse(entry.trigger).data }, entry.gitBranch),
        rebuild: isRequestedRebuild(entry),
    };
}

function useDebounced(value: string) {
    const [settled, setSettled] = useState(value);
    useEffect(() => {
        const timer = setTimeout(() => setSettled(value), SEARCH_DELAY_MS);
        return () => clearTimeout(timer);
    }, [value]);
    return settled;
}

/** The list's shape while it loads: a day's label over rows with the row's own columns. */
function DeploymentsSkeleton() {
    return (
        <div role="status" aria-label="Loading Deployments">
            <Skeleton className="mb-2 h-3 w-13" />
            <div className="list-group">
                {SKELETON_ROWS.map((row) => (
                    <div key={row} className="dep-skel" aria-hidden>
                        <Skeleton className="size-3.5 rounded-full" />
                        <span className="flex items-center gap-3">
                            <Skeleton className="size-5.5" />
                            <Skeleton className="h-3 w-22" />
                        </span>
                        <Skeleton className="h-3 w-3/5" />
                        <Skeleton className="h-3 w-13" />
                        <Skeleton className="h-3 w-10" />
                    </div>
                ))}
            </div>
        </div>
    );
}

/** The Organization's Deployments, newest first and grouped by day, filtered on the server and paged. */
export default function DeploymentsList({ filters, onClear }: { filters: Filters; onClear: () => void }) {
    const search = useDebounced(filters.search.trim());
    const list = useApiInfiniteQuery(appContracts.listDeployments, {
        query: { limit: DEPLOYMENTS_PAGE_SIZE, ...deploymentsQuery(filters, search) },
    });
    const rows = useMemo(() => list.data?.pages.flatMap(({ items }) => items.map(listRow)) ?? [], [list.data]);
    if (list.error) return <ErrorBlock presentation={presentFailure(list.error)} />;
    if (!list.data) return <DeploymentsSkeleton />;
    return (
        <div>
            <DeploymentDays rows={rows} filtered={isFiltered(filters)} onClear={onClear} />
            {list.hasNextPage && (
                <div className="list-foot">
                    <span>Showing {rows.length}</span>
                    <span className="grow" />
                    <Button
                        size="sm"
                        variant="outline"
                        disabled={list.isFetchingNextPage}
                        onClick={() => void list.fetchNextPage()}
                    >
                        {list.isFetchingNextPage ? (
                            <>
                                <Loader size="sm" /> Loading
                            </>
                        ) : (
                            "Load more"
                        )}
                    </Button>
                </div>
            )}
        </div>
    );
}

function DeploymentDays({
    rows,
    filtered,
    onClear,
}: {
    rows: DeploymentListRow[];
    filtered: boolean;
    onClear: () => void;
}) {
    const { formatDate } = useDateFormat();
    const { permissions } = usePermissions();
    const commands = useDeploymentCommands();
    const deploying = useDeployingApps(rows);
    if (rows.length === 0) {
        return filtered ? (
            <EmptyState
                icon={ProductIcon.deployment}
                title="No Deployments match"
                description="Nothing deployed with those filters."
                action={
                    <Button size="sm" variant="outline" onClick={onClear}>
                        Clear filters
                    </Button>
                }
            />
        ) : (
            <EmptyState
                icon={ProductIcon.deployment}
                title="No deployments yet"
                description="Deploy an App and its Deployments show here."
            />
        );
    }
    const now = new Date();
    return groupByDay(rows, (date) => dayLabel(date, now, formatDate)).map(({ day, rows: dayRows }) => (
        <section key={day} aria-label={day}>
            <h2 className="day-label">{day}</h2>
            <ul className="list-group dep-list">
                {dayRows.map((row) => (
                    <DeploymentListItem
                        key={row.id}
                        row={row}
                        canDeploy={permissions?.canWriteApp(row.appId, row.projectId) === true}
                        deploying={deploying.has(row.appId)}
                        commands={commands}
                    />
                ))}
            </ul>
        </section>
    ));
}

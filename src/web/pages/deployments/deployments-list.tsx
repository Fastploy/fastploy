import { useEffect, useState } from "react";
import { appContracts } from "@/shared/contracts/app";
import { deploymentTriggerZodModel } from "@/shared/model/deployment-info.model";
import { ChoiceSelect } from "@/web/components/custom/choice-select";
import EmptyState from "@/web/components/custom/empty-state";
import { ErrorBlock } from "@/web/components/custom/error-block";
import { ProductIcon } from "@/web/components/custom/product-icons";
import { SearchInput } from "@/web/components/custom/search-input";
import { Button } from "@/web/components/ui/button";
import { SegmentedControl, SegmentedControlItem } from "@/web/components/ui/segmented-control";
import { SkeletonRows } from "@/web/components/ui/skeleton";
import { presentFailure } from "@/web/lib/api/problem-ui";
import { useApiInfiniteQuery, useApiQuery } from "@/web/lib/api/use-api";
import { useDateFormat } from "@/web/lib/hooks/use-date-format";
import { deploymentOrigin } from "@/web/pages/project/app/$appId/overview/deployments.utils";
import { dayLabel, groupByDay, isRequestedRebuild } from "./deployment-history.utils";
import { DeploymentListItem, type DeploymentListRow } from "./deployment-row";
import { DEPLOYMENTS_PAGE_SIZE } from "./deployments-paging";

const ALL = "all";
/** How long the search waits after the last key before it asks the API. */
const SEARCH_DELAY_MS = 250;

type StateFilter = "all" | "active" | "failed";
const STATES: { value: StateFilter; label: string }[] = [
    { value: "all", label: "All" },
    { value: "active", label: "In progress" },
    { value: "failed", label: "Failed" },
];

function listRow(entry: Omit<DeploymentListRow, "origin" | "rebuild">): DeploymentListRow {
    return {
        ...entry,
        origin: deploymentOrigin(
            {
                trigger: deploymentTriggerZodModel.safeParse(entry.trigger).data,
                triggeredBy: entry.triggeredBy ?? undefined,
            },
            entry.gitBranch,
        ),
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

type Filters = { search: string; projectId: string; environmentId: string; state: StateFilter };

/** The search, the Project and Environment pickers and the status, on one line from a tablet up. */
function FilterBar({ filters, onChange }: { filters: Filters; onChange: (next: Partial<Filters>) => void }) {
    const projects = useApiQuery(appContracts.listProjects).data?.projects ?? [];
    const project = projects.find(({ id }) => id === filters.projectId);
    const environments = project ? project.environments : projects.flatMap(({ environments }) => environments);
    return (
        <div className="flex flex-col gap-3 md:flex-row md:items-center">
            <SearchInput
                aria-label="Search Deployments"
                placeholder="App, commit or message"
                value={filters.search}
                onChange={(event) => onChange({ search: event.target.value })}
                containerClassName="md:max-w-80"
            />
            <div className="flex flex-wrap items-center gap-2">
                <ChoiceSelect
                    value={filters.projectId}
                    onValueChange={(projectId) => onChange({ projectId, environmentId: ALL })}
                    options={[
                        { value: ALL, label: "All Projects" },
                        ...projects.map(({ id, name }) => ({ value: id, label: name })),
                    ]}
                    triggerProps={{ "aria-label": "Project", className: "w-auto min-w-36" }}
                />
                <ChoiceSelect
                    value={filters.environmentId}
                    onValueChange={(environmentId) => onChange({ environmentId })}
                    options={[
                        { value: ALL, label: "All Environments" },
                        ...environments.map(({ id, name }) => ({ value: id, label: name })),
                    ]}
                    triggerProps={{ "aria-label": "Environment", className: "w-auto min-w-36" }}
                />
                <SegmentedControl
                    value={filters.state}
                    onValueChange={(state) => onChange({ state: state as StateFilter })}
                    aria-label="Status"
                >
                    {STATES.map(({ value, label }) => (
                        <SegmentedControlItem key={value} value={value}>
                            {label}
                        </SegmentedControlItem>
                    ))}
                </SegmentedControl>
            </div>
        </div>
    );
}

const filtered = (filters: Filters) =>
    Boolean(filters.search) || filters.projectId !== ALL || filters.environmentId !== ALL || filters.state !== ALL;

/** The Organization's Deployments, newest first and grouped by day, filtered on the server and paged. */
export default function DeploymentsList() {
    const [filters, setFilters] = useState<Filters>({ search: "", projectId: ALL, environmentId: ALL, state: ALL });
    const search = useDebounced(filters.search.trim());
    const list = useApiInfiniteQuery(appContracts.listDeployments, {
        query: {
            limit: DEPLOYMENTS_PAGE_SIZE,
            ...(search ? { search } : {}),
            ...(filters.projectId !== ALL ? { projectId: filters.projectId } : {}),
            ...(filters.environmentId !== ALL ? { environmentId: filters.environmentId } : {}),
            ...(filters.state !== ALL ? { state: filters.state } : {}),
        },
    });
    return (
        <div className="flex flex-col gap-section-gap">
            <FilterBar filters={filters} onChange={(next) => setFilters((current) => ({ ...current, ...next }))} />
            {list.error ? (
                <ErrorBlock presentation={presentFailure(list.error)} />
            ) : list.data ? (
                <DeploymentDays
                    rows={list.data.pages.flatMap(({ items }) => items.map(listRow))}
                    filtered={filtered(filters)}
                />
            ) : (
                <SkeletonRows label="Loading Deployments" />
            )}
            {list.hasNextPage && (
                <Button
                    variant="outline"
                    className="self-center"
                    disabled={list.isFetchingNextPage}
                    onClick={() => void list.fetchNextPage()}
                >
                    {list.isFetchingNextPage ? "Loading…" : "Show more"}
                </Button>
            )}
        </div>
    );
}

function DeploymentDays({ rows, filtered }: { rows: DeploymentListRow[]; filtered: boolean }) {
    const { formatDate } = useDateFormat();
    if (rows.length === 0) {
        return filtered ? (
            <EmptyState size="sm" icon={ProductIcon.deployment} title="No Deployments match these filters" />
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
        <section key={day} aria-label={day} className="space-y-2">
            <h2 className="text-heading-14 text-muted-foreground">{day}</h2>
            <ul className="divide-y overflow-hidden rounded-lg border">
                {dayRows.map((row) => (
                    <DeploymentListItem key={row.id} row={row} />
                ))}
            </ul>
        </section>
    ));
}

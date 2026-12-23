import { IconHistory, IconPackageFilled } from "@tabler/icons-react";
import { useRouter } from "@tanstack/react-router";
import { useState } from "react";
import { appContracts } from "@/shared/contracts/app";
import { environmentLabel } from "@/shared/format/environment";
import { CatchUtils } from "@/shared/utils/catch.utils";
import { type FilterChoice, type FilterGroup, FilterPicker } from "@/web/components/custom/filter-picker";
import { SearchInput } from "@/web/components/custom/search-input";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/web/components/ui/tabs";
import { useApiQuery } from "@/web/lib/api/use-api";
import { usePageLocation } from "@/web/lib/hooks/use-page-location";
import { useSearchParams, useSetSearchParam } from "@/web/lib/hooks/use-search-params";
import BuildsTable from "../builds/builds-table";
import { ALL, type Filters, NO_FILTERS, type StateFilter } from "./deployments-filters";
import DeploymentsList from "./deployments-list";

const VIEWS = ["history", "builds"] as const;
type View = (typeof VIEWS)[number];

/** The statuses the Status picker narrows History to, in the order a Deployment passes them. */
const STATES: readonly FilterChoice[] = [
    { value: ALL, label: "All" },
    { value: "active", label: "In progress" },
    { value: "APPLIED", label: "Deployed" },
    { value: "SUPERSEDED", label: "Replaced" },
    { value: "failed", label: "Failed" },
    { value: "CANCELLED", label: "Cancelled" },
];

/**
 * Starts a view's first reads (router.tsx) as the pointer or focus reaches its switch, as a link to a page does, so a
 * switch shows the view with its data instead of its skeleton for a moment.
 */
function usePreloadView() {
    const router = useRouter();
    const pathname = usePageLocation((location) => location.pathname);
    const searchParams = useSearchParams();
    return (view: View) => {
        const params = new URLSearchParams(searchParams);
        params.set("view", view);
        CatchUtils.detach(router.preloadRoute({ to: pathname, href: `${pathname}?${params}` }), `Loading ${view}`);
    };
}

/** The search and a picker per thing people create, then the view switch at the line's end. */
function Toolbar({
    filters,
    onChange,
    view,
}: {
    filters: Filters;
    onChange: (next: Partial<Filters>) => void;
    view: View;
}) {
    const projects = useApiQuery(appContracts.listProjectNames).data?.projects ?? [];
    const preload = usePreloadView();
    const project = projects.find(({ id }) => id === filters.projectId);
    const environmentChoice = ({ id, name }: { id: string; name: string }) => ({
        value: id,
        label: environmentLabel(name),
    });
    // With every Project in view, each Project's Environments sit under its name: "Production" alone would repeat.
    const environments: (FilterChoice | FilterGroup)[] = project
        ? project.environments.map(environmentChoice)
        : projects.map(({ id, name, environments }) => ({
              id,
              group: name,
              choices: environments.map(environmentChoice),
          }));
    return (
        <div className="toolbar dep-toolbar">
            <SearchInput
                aria-label={view === "builds" ? "Search Builds" : "Search Deployments"}
                placeholder="App, commit or message"
                value={filters.search}
                onChange={(event) => onChange({ search: event.target.value })}
                containerClassName="dep-search"
            />
            <FilterPicker
                label="Project"
                value={filters.projectId}
                onChange={(projectId) => onChange({ projectId, environmentId: ALL })}
                choices={[
                    { value: ALL, label: "All" },
                    ...projects.map(({ id, name }) => ({ value: id, label: name })),
                ]}
            />
            <FilterPicker
                label="Environment"
                value={filters.environmentId}
                onChange={(environmentId) => onChange({ environmentId })}
                choices={[{ value: ALL, label: "All" }, ...environments]}
            />
            {/* Builds have no Deployment status of their own, so the Status filter belongs to History. */}
            {view === "history" && (
                <FilterPicker
                    label="Status"
                    value={filters.state}
                    onChange={(state) => onChange({ state: state as StateFilter })}
                    choices={STATES}
                />
            )}
            <TabsList className="sm view-switch">
                <TabsTrigger
                    value="history"
                    onPointerEnter={() => preload("history")}
                    onFocus={() => preload("history")}
                >
                    <IconHistory aria-hidden />
                    History
                </TabsTrigger>
                <TabsTrigger value="builds" onPointerEnter={() => preload("builds")} onFocus={() => preload("builds")}>
                    <IconPackageFilled aria-hidden />
                    Builds
                </TabsTrigger>
            </TabsList>
        </div>
    );
}

/** What shipped and what was built, under one search and the same pickers; each App's live status is Monitoring's. */
export default function DeploymentsView() {
    const searchParams = useSearchParams();
    const changeView = useSetSearchParam("view");
    const requested = searchParams.get("view");
    const view: View = VIEWS.includes(requested as View) ? (requested as View) : "history";
    const [filters, setFilters] = useState<Filters>(NO_FILTERS);
    const change = (next: Partial<Filters>) => setFilters((current) => ({ ...current, ...next }));

    return (
        <Tabs value={view} onValueChange={changeView}>
            <Toolbar filters={filters} onChange={change} view={view} />
            <TabsContent value="history" className="mt-0">
                <DeploymentsList filters={filters} onClear={() => setFilters(NO_FILTERS)} />
            </TabsContent>
            <TabsContent value="builds" className="mt-0">
                <BuildsTable filters={filters} onClear={() => setFilters(NO_FILTERS)} />
            </TabsContent>
        </Tabs>
    );
}

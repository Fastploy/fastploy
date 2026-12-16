import { IconAlertCircleFilled, IconPlayerStopFilled, IconQuestionMark } from "@tabler/icons-react";
import { environmentLabel } from "@/shared/format/environment";
import type { DeploymentStatus } from "@/shared/model/deployment-info.model";
import { describeStatus } from "@/shared/status/registry";
import { appPath, projectPath } from "@/shared/utils/dashboard-paths.utils";
import EmptyState from "@/web/components/custom/empty-state";
import { PageSection } from "@/web/components/custom/page-header";
import { ProductIcon } from "@/web/components/custom/product-icons";
import { Button } from "@/web/components/ui/button";
import { Link } from "@/web/components/ui/link";
import { LIST_ROW_LINK, ListRow, ListRowGroup } from "@/web/components/ui/list-row";
import { Loader } from "@/web/components/ui/loader";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/web/components/ui/tooltip";
import { SUMMARY_ROWS } from "@/web/lib/utils/pagination.utils";
import { cn } from "@/web/lib/utils/utils";
import {
    type AppState,
    appState,
    appsByEnvironment,
    countStates,
    type OverviewApp,
    type OverviewProject,
    projectsByAttention,
} from "./overview.utils";

type Statuses = Map<string, DeploymentStatus | undefined>;

const CELL: Record<AppState, string> = {
    running: "bg-success/70",
    busy: "bg-info/70",
    failed: "bg-danger",
    stopped: "bg-surface-active",
    unknown: "bg-warning/70",
    checking: "bg-surface-active",
};

/** A mark in every cell but a running one's, so a state never rests on colour alone. */
const CELL_MARK: Partial<Record<AppState, React.ReactNode>> = {
    failed: <IconAlertCircleFilled className="size-3 text-background" aria-hidden="true" />,
    busy: <Loader className="size-3 text-background" />,
    stopped: <IconPlayerStopFilled className="size-3 text-muted-foreground" aria-hidden="true" />,
    unknown: <IconQuestionMark className="size-3 text-background" aria-hidden="true" />,
};

/** Every Project as a row of its Apps, one cell each in the colour of its live state. */
export function FleetSection({
    projects,
    statuses,
    emptyAction,
    emptyHint,
}: {
    projects: OverviewProject[];
    statuses: Statuses;
    /** Creating the first Project, for those who may. */
    emptyAction?: React.ReactNode;
    /** Why there is no action, when there is none. */
    emptyHint?: string;
}) {
    const stateOf = (appId: string) => appState(statuses.get(appId));
    return (
        <PageSection
            title="Projects"
            fact={projects.length > 0 ? projects.length : undefined}
            actions={
                projects.length > SUMMARY_ROWS && (
                    <Button variant="ghost" size="sm" asChild>
                        <Link href="/projects">View all</Link>
                    </Button>
                )
            }
        >
            {projects.length === 0 ? (
                <EmptyState
                    size="sm"
                    icon={ProductIcon.project}
                    title="No Projects yet"
                    description={emptyHint}
                    action={emptyAction}
                />
            ) : (
                <ListRowGroup>
                    {projectsByAttention(projects, stateOf)
                        .slice(0, SUMMARY_ROWS)
                        .map((project) => (
                            <FleetRow key={project.id} project={project} statuses={statuses} />
                        ))}
                </ListRowGroup>
            )}
        </PageSection>
    );
}

/** One line per Project: its name, each Environment's Apps as cells, and how many run. */
function FleetRow({ project, statuses }: { project: OverviewProject; statuses: Statuses }) {
    const counts = countStates(project.apps.map(({ id }) => appState(statuses.get(id))));
    return (
        <ListRow interactive className="relative flex-col items-stretch gap-2 md:flex-row md:items-center md:gap-6">
            <Link
                href={projectPath(project.id)}
                className={cn("min-w-0 truncate text-label-14 md:w-48 md:shrink-0", LIST_ROW_LINK)}
                title={project.name}
            >
                {project.name}
            </Link>
            <div className="flex min-w-0 flex-1 flex-wrap items-center gap-x-6 gap-y-2">
                {project.apps.length === 0 && <span className="text-copy-13 text-tertiary">No Apps yet</span>}
                {appsByEnvironment(project.apps).map(({ environmentName, apps }) => (
                    <div key={environmentName} className="flex min-w-0 items-center gap-3">
                        <span className="w-20 shrink-0 truncate text-label-12 text-muted-foreground">
                            {environmentLabel(environmentName)}
                        </span>
                        <div className="flex min-w-0 flex-wrap gap-2">
                            {apps.map((app) => (
                                <AppCell key={app.id} projectId={project.id} app={app} status={statuses.get(app.id)} />
                            ))}
                        </div>
                    </div>
                ))}
            </div>
            <FleetCounts counts={counts} />
        </ListRow>
    );
}

/** "20 running", or the failures first and in red. */
function FleetCounts({ counts }: { counts: ReturnType<typeof countStates> }) {
    const parts = [
        counts.running > 0 && `${counts.running} running`,
        counts.busy > 0 && `${counts.busy} deploying`,
        counts.stopped > 0 && `${counts.stopped} stopped`,
        counts.unknown > 0 && `${counts.unknown} unknown`,
    ].filter(Boolean);
    return (
        <p className="shrink-0 text-copy-13 tabular-nums text-muted-foreground md:text-right">
            {counts.failed > 0 && <span className="text-danger">{counts.failed} failed</span>}
            {counts.failed > 0 && parts.length > 0 && " · "}
            {parts.join(" · ")}
        </p>
    );
}

function AppCell({ projectId, app, status }: { projectId: string; app: OverviewApp; status?: DeploymentStatus }) {
    const label = status ? describeStatus("app", status).label : "Checking…";
    return (
        <Tooltip>
            <TooltipTrigger asChild>
                <Link
                    href={appPath({ projectId, environmentId: app.environmentId, appId: app.id })}
                    aria-label={`${app.name}: ${label}`}
                    className={cn(
                        "relative z-raised flex size-5 items-center justify-center rounded-chip transition-transform duration-fast hover:scale-125 focus-visible:focus-ring",
                        CELL[appState(status)],
                    )}
                >
                    {CELL_MARK[appState(status)]}
                </Link>
            </TooltipTrigger>
            <TooltipContent>
                {app.name} · {label}
            </TooltipContent>
        </Tooltip>
    );
}

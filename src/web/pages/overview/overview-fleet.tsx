import { IconArrowRight, IconChevronRight } from "@tabler/icons-react";
import { environmentLabel } from "@/shared/format/environment";
import type { DeploymentStatus } from "@/shared/model/deployment-info.model";
import { appPath, environmentPath, projectPath } from "@/shared/utils/dashboard-paths.utils";
import { AppCell, MoreCell } from "@/web/components/custom/app-cell";
import EmptyState from "@/web/components/custom/empty-state";
import { ProductIcon } from "@/web/components/custom/product-icons";
import { RelativeTime } from "@/web/components/custom/relative-time";
import { Button } from "@/web/components/ui/button";
import { Link } from "@/web/components/ui/link";
import { LIST_ROW_LINK } from "@/web/components/ui/list-row";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/web/components/ui/tooltip";
import { type AppState, cellLayout, cellState } from "@/web/lib/utils/app-state.utils";
import { SUMMARY_ROWS } from "@/web/lib/utils/list-limit.utils";
import { cn } from "@/web/lib/utils/utils";
import { NodeMark } from "@/web/pages/project/$projectId/node-mark";
import {
    appsByEnvironment,
    type OverviewApp,
    type OverviewProject,
    projectFacts,
    projectsByAttention,
} from "./overview.utils";

/** What the board knows of each App: its live status and whether its newest deploy failed. */
export type FleetFacts = {
    statusOf: (appId: string) => DeploymentStatus | undefined;
    stateOf: (appId: string) => AppState;
    lastDeployFailed: (appId: string) => boolean;
    /** When each Project last had a deploy go live, where the recent Deployments say. */
    lastDeployed: Map<string, string>;
};

/** A row shows three Environments; the rest are counted under them. */
const SHOWN_ENVIRONMENTS = 3;

/** Every Project as a row of its Environments, each App a cell whose bottom edge is its live state. */
export function FleetSection({
    projects,
    facts,
    emptyAction,
    emptyHint,
}: {
    projects: OverviewProject[];
    facts: FleetFacts;
    /** Creating the first Project, for those who may. */
    emptyAction?: React.ReactNode;
    /** Why there is no action, when there is none. */
    emptyHint?: string;
}) {
    return (
        <section className="section" aria-labelledby="overview-projects">
            <div className="section-head">
                <h2 id="overview-projects">Projects</h2>
                {projects.length > 0 && <span className="count">{projects.length}</span>}
                <div className="actions">
                    <Button variant="ghost" size="sm" asChild>
                        <Link href="/projects">All Projects</Link>
                    </Button>
                </div>
            </div>
            {projects.length === 0 ? (
                <EmptyState
                    size="sm"
                    icon={ProductIcon.projects}
                    title="No Projects yet"
                    description={emptyHint}
                    action={emptyAction}
                />
            ) : (
                <div className="list-group board">
                    {projectsByAttention(projects, facts.stateOf, facts.lastDeployed)
                        .slice(0, SUMMARY_ROWS)
                        .map((project) => (
                            <FleetRow key={project.id} project={project} facts={facts} />
                        ))}
                    {projects.length > SUMMARY_ROWS && (
                        <Link href="/projects" className="board-foot">
                            All {projects.length} Projects
                            <IconArrowRight className="size-3.5" aria-hidden="true" />
                        </Link>
                    )}
                </div>
            )}
        </section>
    );
}

/** One Project: its mark and counts, up to three Environments of cells, and when it last deployed if known. */
function FleetRow({ project, facts }: { project: OverviewProject; facts: FleetFacts }) {
    const environments = appsByEnvironment(project.apps);
    const hidden = environments.slice(SHOWN_ENVIRONMENTS);
    const deployedAt = facts.lastDeployed.get(project.id);
    return (
        <div className="board-row">
            <div className="flex items-center gap-3">
                <span className="mark">
                    <ProductIcon.projects aria-hidden="true" />
                </span>
                <div className="stack-2">
                    <Link href={projectPath(project.id)} className={cn("truncate", LIST_ROW_LINK)} title={project.name}>
                        {project.name}
                    </Link>
                    <span className="truncate">{projectFacts(project)}</span>
                </div>
            </div>
            <div className="envs">
                {environments.slice(0, SHOWN_ENVIRONMENTS).map(({ environmentId, environmentName, apps }) => (
                    // The whole line opens its own Environment; the row around it opens the Project's default one.
                    <div key={environmentId} className="env">
                        <Link
                            href={environmentPath({ projectId: project.id, environmentId })}
                            className={cn("env-name truncate focus-visible:focus-ring", LIST_ROW_LINK)}
                        >
                            {environmentLabel(environmentName)}
                        </Link>
                        <Cells projectId={project.id} environmentName={environmentName} apps={apps} facts={facts} />
                    </div>
                ))}
                {hidden.length > 0 && (
                    <div className="env">
                        <span />
                        <Tooltip>
                            <TooltipTrigger asChild>
                                <button type="button" className="env-more relative z-raised focus-visible:focus-ring">
                                    +{hidden.length} more {hidden.length === 1 ? "Environment" : "Environments"}
                                </button>
                            </TooltipTrigger>
                            <TooltipContent>
                                {hidden.length} more {hidden.length === 1 ? "Environment" : "Environments"}
                                <span className="tip-sub">
                                    {hidden.map(({ environmentName }) => environmentLabel(environmentName)).join(", ")}
                                </span>
                            </TooltipContent>
                        </Tooltip>
                    </div>
                )}
            </div>
            {/* On a phone the row's own chevron says nothing without the time beside it, so it goes with it. */}
            <div className={cn("side", !deployedAt && "no-time")}>
                {deployedAt && <RelativeTime at={deployedAt} lead="Last deploy" />}
                <IconChevronRight className="size-3.5" aria-hidden="true" />
            </div>
        </div>
    );
}

/** An Environment's Apps as cells: ten on a line, six on a phone, the last counting the rest. */
function Cells({
    projectId,
    environmentName,
    apps,
    facts,
}: {
    projectId: string;
    environmentName: string;
    apps: OverviewApp[];
    facts: FleetFacts;
}) {
    const layout = cellLayout(apps.length);
    return (
        <ul className="cells env-cells" aria-label={`Apps in ${environmentLabel(environmentName)}`}>
            {apps.slice(0, layout.rendered).map((app, index) => (
                // Past the sixth, a phone counts them in its last cell instead.
                <li key={app.id} className={cn(index >= layout.phoneFrom && "wide-only")}>
                    <AppCellOf projectId={projectId} environmentName={environmentName} app={app} facts={facts} />
                </li>
            ))}
            {layout.wideMore > 0 && (
                <li className="wide-more">
                    <MoreCell names={apps.slice(-layout.wideMore).map(({ name }) => name)} />
                </li>
            )}
            {layout.phoneMore > 0 && (
                <li className="phone-more">
                    <MoreCell names={apps.slice(-layout.phoneMore).map(({ name }) => name)} />
                </li>
            )}
        </ul>
    );
}

function AppCellOf({
    projectId,
    environmentName,
    app,
    facts,
}: {
    projectId: string;
    environmentName: string;
    app: OverviewApp;
    facts: FleetFacts;
}) {
    return (
        <AppCell
            href={appPath({ projectId, environmentId: app.environmentId, appId: app.id })}
            name={app.name}
            environmentName={environmentName}
            cell={cellState(facts.stateOf(app.id), facts.lastDeployFailed(app.id))}
            status={facts.statusOf(app.id)}
            mark={<NodeMark app={app} />}
        />
    );
}

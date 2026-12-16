import { IconArrowRight, IconChevronRight } from "@tabler/icons-react";
import { formatAge } from "@/shared/format/date";
import { environmentLabel } from "@/shared/format/environment";
import type { DeploymentStatus } from "@/shared/model/deployment-info.model";
import { describeStatus } from "@/shared/status/registry";
import { appPath, projectPath } from "@/shared/utils/dashboard-paths.utils";
import EmptyState from "@/web/components/custom/empty-state";
import { ProductIcon } from "@/web/components/custom/product-icons";
import { Button } from "@/web/components/ui/button";
import { Link } from "@/web/components/ui/link";
import { LIST_ROW_LINK } from "@/web/components/ui/list-row";
import { Loader } from "@/web/components/ui/loader";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/web/components/ui/tooltip";
import { SUMMARY_ROWS } from "@/web/lib/utils/pagination.utils";
import { cn } from "@/web/lib/utils/utils";
import {
    type AppState,
    appsByEnvironment,
    type CellState,
    cellLayout,
    cellState,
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
                    icon={ProductIcon.project}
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
                    <ProductIcon.project aria-hidden="true" />
                </span>
                <div className="stack-2">
                    <Link href={projectPath(project.id)} className={cn("truncate", LIST_ROW_LINK)} title={project.name}>
                        {project.name}
                    </Link>
                    <span className="truncate">{projectFacts(project)}</span>
                </div>
            </div>
            <div className="envs">
                {environments.slice(0, SHOWN_ENVIRONMENTS).map(({ environmentName, apps }) => (
                    <div key={environmentName} className="env">
                        <span className="env-name truncate">{environmentLabel(environmentName)}</span>
                        <Cells projectId={project.id} environmentName={environmentName} apps={apps} facts={facts} />
                    </div>
                ))}
                {hidden.length > 0 && (
                    <div className="env">
                        <span />
                        <Tooltip>
                            <TooltipTrigger asChild>
                                <button type="button" className="env-more relative z-raised">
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
            <div className="side">
                {deployedAt && <span>{deployedLine(deployedAt)}</span>}
                <IconChevronRight className="size-3.5" aria-hidden="true" />
            </div>
        </div>
    );
}

/** "Deployed 26m ago", or "Deployed just now". */
function deployedLine(at: string) {
    const age = formatAge(at);
    return age === "now" ? "Deployed just now" : `Deployed ${age} ago`;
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
        <div className="cells">
            {apps.slice(0, layout.rendered).map((app, index) => (
                <AppCell
                    key={app.id}
                    projectId={projectId}
                    environmentName={environmentName}
                    app={app}
                    facts={facts}
                    wideOnly={index >= layout.phoneFrom}
                />
            ))}
            {layout.wideMore > 0 && <MoreCell apps={apps.slice(-layout.wideMore)} className="wide-more" />}
            {layout.phoneMore > 0 && <MoreCell apps={apps.slice(-layout.phoneMore)} className="phone-more" />}
        </div>
    );
}

function MoreCell({ apps, className }: { apps: OverviewApp[]; className: string }) {
    return (
        <Tooltip>
            <TooltipTrigger asChild>
                <button type="button" className={cn("cell more z-raised", className)}>
                    +{apps.length}
                </button>
            </TooltipTrigger>
            <TooltipContent>
                {apps.length} more Apps
                <span className="tip-sub">{apps.map(({ name }) => name).join(", ")}</span>
            </TooltipContent>
        </Tooltip>
    );
}

/** The words a cell's tooltip leads with, and the line under them. */
function cellWords(cell: CellState, status: DeploymentStatus | undefined, environmentName: string) {
    if (cell === "attn") return { label: "Last deploy failed", sub: "Still serving the previous Deployment" };
    return {
        label: status ? describeStatus("app", status).label : "Checking…",
        sub: environmentLabel(environmentName),
    };
}

function AppCell({
    projectId,
    environmentName,
    app,
    facts,
    wideOnly,
}: {
    projectId: string;
    environmentName: string;
    app: OverviewApp;
    facts: FleetFacts;
    /** Hidden on a phone, where the line's last cell counts it instead. */
    wideOnly: boolean;
}) {
    const status = facts.statusOf(app.id);
    const cell = cellState(facts.stateOf(app.id), facts.lastDeployFailed(app.id));
    const { label, sub } = cellWords(cell, status, environmentName);
    return (
        <Tooltip>
            <TooltipTrigger asChild>
                <Link
                    href={appPath({ projectId, environmentId: app.environmentId, appId: app.id })}
                    aria-label={`${app.name}: ${label}`}
                    className={cn("cell z-raised focus-visible:focus-ring", cell, wideOnly && "wide-only")}
                >
                    {cell === "deploying" ? <Loader /> : <ProductIcon.app aria-hidden="true" />}
                </Link>
            </TooltipTrigger>
            <TooltipContent>
                {app.name} · {label}
                <span className="tip-sub">{sub}</span>
            </TooltipContent>
        </Tooltip>
    );
}

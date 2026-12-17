import type { ProjectSummary } from "@/shared/contracts/app/projects";
import type { ProjectDeletionModel } from "@/shared/model/project-extended.model";
import { appPath, projectPath } from "@/shared/utils/dashboard-paths.utils";
import { AppCell, MoreCell } from "@/web/components/custom/app-cell";
import { DeletingIcon } from "@/web/components/custom/deleting-icon";
import { MultiStateProgress } from "@/web/components/custom/multi-state-progress";
import { ProductIcon } from "@/web/components/custom/product-icons";
import { RelativeTime } from "@/web/components/custom/relative-time";
import { Avatar } from "@/web/components/ui/avatar";
import { Button } from "@/web/components/ui/button";
import { Link } from "@/web/components/ui/link";
import { Skeleton } from "@/web/components/ui/skeleton";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/web/components/ui/tooltip";
import { cn } from "@/web/lib/utils/utils";
import { NodeMark } from "@/web/pages/project/$projectId/node-mark";
import { ProjectMinimap } from "./project-minimap";
import {
    cardCellLayout,
    failedApps,
    failedWords,
    lastActivity,
    type ProjectApp,
    projectCounts,
} from "./projects.utils";

/**
 * One Project as the design's card: its canvas in miniature, its name and size, its Apps as cells, and what happened
 * last. The whole card opens the Project; its cells and menu sit above that link. The list view lays the same parts out
 * as a row without the miniature (design-pages.css), so both views are one set of elements.
 */
export function ProjectCard({
    project,
    apps,
    menu,
    asRow,
    onDeleteWithoutBackup,
}: {
    project: ProjectSummary;
    apps: ProjectApp[];
    menu: React.ReactNode;
    /** The list view's row instead of a card. */
    asRow: boolean;
    /** Only for admins, who may delete the Project. */
    onDeleteWithoutBackup?: () => void;
}) {
    // A Project being deleted does not open: its Apps are going away.
    const deleting = Boolean(project.deletionRequestedAt);
    return (
        <article className={cn("proj-card", asRow && "as-row", !deleting && "openable")} aria-label={project.name}>
            {!deleting && (
                <Link
                    href={projectPath(project.id)}
                    className={cn("card-link", asRow ? "focus-visible:focus-ring-inset" : "focus-visible:focus-ring")}
                    aria-label={`Open ${project.name}`}
                />
            )}
            <ProjectMinimap preview={project.canvasPreview} apps={apps} />
            <div className="proj-body">
                <span className="mark proj-mark">
                    <ProductIcon.projects aria-hidden="true" />
                </span>
                <div className="proj-title">
                    <div className="stack-2 proj-name">
                        <span className="truncate" title={project.name}>
                            {project.name}
                        </span>
                        <span className="truncate">{projectCounts(apps.length, project.environments.length)}</span>
                    </div>
                    {menu && <div className="proj-menu">{menu}</div>}
                </div>
                {project.deletion ? (
                    <ProjectDeletionStatus deletion={project.deletion} onDeleteWithoutBackup={onDeleteWithoutBackup} />
                ) : (
                    <>
                        {apps.length > 0 && <ProjectCells projectId={project.id} apps={apps} named={asRow} />}
                        <ProjectFoot apps={apps} />
                    </>
                )}
            </div>
        </article>
    );
}

/** The Project's Apps as cells; a row of the list view has the room to name each one. */
function ProjectCells({ projectId, apps, named }: { projectId: string; apps: ProjectApp[]; named: boolean }) {
    const layout = cardCellLayout(apps.length);
    // Before the live statuses load, a cell knows neither its App's name nor where it runs: the line only holds its
    // shape, and the foot says it is checking.
    if (apps.some(({ cell }) => cell === "checking")) return <CheckingCells apps={apps} layout={layout} />;
    const names = (count: number) => apps.slice(-count).map(({ name }) => name);
    return (
        // Only the cells take the pointer: the rest of the line opens the Project, as the card does.
        <ul className="cells card-cells pointer-events-none" aria-label="Apps">
            {apps.slice(0, layout.rendered).map((app, index) => (
                // Past the seventh, a narrow card counts them in its last cell instead.
                <li key={app.id} className={cn("pointer-events-auto", index >= layout.phoneFrom && "wide-only")}>
                    <AppCell
                        href={appPath({ projectId, environmentId: app.environmentId, appId: app.id })}
                        name={app.name}
                        environmentName={app.environmentName}
                        cell={app.cell}
                        status={app.status}
                        mark={<NodeMark app={app} />}
                        named={named}
                    />
                </li>
            ))}
            {layout.wideMore > 0 && (
                <li className="wide-more pointer-events-auto">
                    <MoreCell names={names(layout.wideMore)} />
                </li>
            )}
            {layout.phoneMore > 0 && (
                <li className="phone-more pointer-events-auto">
                    <MoreCell names={names(layout.phoneMore)} />
                </li>
            )}
        </ul>
    );
}

/** The line of cells, as plain shapes, while their Apps are checked. */
function CheckingCells({ apps, layout }: { apps: ProjectApp[]; layout: ReturnType<typeof cardCellLayout> }) {
    return (
        <ul className="cells card-cells" aria-hidden="true">
            {apps.slice(0, layout.rendered).map(({ id }, index) => (
                <li key={id} className={cn(index >= layout.phoneFrom && "wide-only")}>
                    <span className="cell checking" />
                </li>
            ))}
            {layout.wideMore > 0 && (
                <li className="wide-more">
                    <span className="cell more">+{layout.wideMore}</span>
                </li>
            )}
            {layout.phoneMore > 0 && (
                <li className="phone-more">
                    <span className="cell more">+{layout.phoneMore}</span>
                </li>
            )}
        </ul>
    );
}

/**
 * Who deployed what last, and how many deploys failed, on one line that keeps its height while the states load. The
 * face is the person who started that Deployment, when the list knows them.
 */
function ProjectFoot({ apps }: { apps: ProjectApp[] }) {
    const checking = apps.some(({ cell }) => cell === "checking");
    const last = checking ? undefined : lastActivity(apps);
    const deployedBy = last?.app.deployedBy;
    const failed = failedApps(apps);
    return (
        <div className="proj-foot">
            {deployedBy && <Deployer name={deployedBy} />}
            <span className="truncate">
                <LastActivity apps={apps} checking={checking} last={last} />
                {deployedBy && <span className="sr-only"> by {deployedBy}</span>}
            </span>
            {failed.length > 0 && <FailedCount apps={failed} />}
        </div>
    );
}

function LastActivity({
    apps,
    checking,
    last,
}: {
    apps: ProjectApp[];
    checking: boolean;
    last: ReturnType<typeof lastActivity>;
}) {
    if (apps.length === 0) return "No Apps yet";
    if (checking) return "Checking status…";
    if (!last) return "Nothing deployed yet";
    const { app, deploying } = last;
    if (deploying) return `${app.name} deploying now`;
    if (!app.deployStartedAt) return "Nothing deployed yet";
    return (
        <RelativeTime
            at={app.deployStartedAt}
            lead={`${app.name} ${app.deployFailed ? "deploy failed" : "deployed"}`}
        />
    );
}

/** The face of who deployed, with their name on hover. */
function Deployer({ name }: { name: string }) {
    return (
        <Tooltip>
            <TooltipTrigger asChild>
                <span className="who">
                    <Avatar name={name} size="sm" />
                </span>
            </TooltipTrigger>
            <TooltipContent>{name}</TooltipContent>
        </Tooltip>
    );
}

/** "1 failed", with which App and why on hover, and in reach of the keyboard. */
function FailedCount({ apps }: { apps: ProjectApp[] }) {
    const [first] = apps;
    const label = apps.length === 1 ? failedWords(first) : apps.map(({ name }) => name).join(", ");
    return (
        <Tooltip>
            <TooltipTrigger asChild>
                <button
                    type="button"
                    className="end text-danger-text rounded-sm focus-visible:focus-ring"
                    aria-label={`${apps.length} failed: ${label}`}
                >
                    {apps.length} failed
                </button>
            </TooltipTrigger>
            <TooltipContent>
                {label}
                {apps.length === 1 && first.failure && <span className="tip-sub">{first.failure}</span>}
            </TooltipContent>
        </Tooltip>
    );
}

/**
 * A Project being deleted says so instead of its Apps: how many of its Apps are gone, over a bar, and why the
 * deletion is stuck when it is. When an App's last Backup failed, an admin may go on without it.
 */
function ProjectDeletionStatus({
    deletion: { total, deleted, error, stopped, lastBackupFailed },
    onDeleteWithoutBackup,
}: {
    deletion: ProjectDeletionModel;
    onDeleteWithoutBackup?: () => void;
}) {
    return (
        <div className="proj-deletion">
            <p className={cn("flex items-center gap-2", stopped ? "text-danger" : "text-muted-foreground")}>
                <DeletingIcon moving={!stopped} className="size-4" />
                {stopped ? "Deletion stopped" : "Deleting"}
                {total > 0 && ` · ${deleted} of ${total} ${total === 1 ? "App" : "Apps"} deleted`}
            </p>
            {total > 0 && <MultiStateProgress segments={[{ value: (deleted / total) * 100, tone: "neutral" }]} />}
            {error && (
                <p className="wrap-anywhere text-danger">
                    {error}
                    {stopped && " Delete the Project again to retry."}
                </p>
            )}
            {lastBackupFailed && onDeleteWithoutBackup && (
                <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    className="self-start"
                    onClick={onDeleteWithoutBackup}
                >
                    Delete without a last Backup
                </Button>
            )}
        </div>
    );
}

/** Its shape while the list loads: a card's (or a row's) empty miniature, title, a line of cells and its foot. */
export function ProjectCardSkeleton({ asRow }: { asRow: boolean }) {
    return (
        <div className={cn("proj-card", asRow && "as-row")} aria-hidden="true">
            <div className="minimap" />
            <div className="proj-body">
                <span className="mark proj-mark" />
                <div className="proj-title">
                    <div className="stack-2">
                        <Skeleton className="h-3.5 w-28" />
                        <Skeleton className="h-3 w-36" />
                    </div>
                </div>
                <div className="cells card-cells">
                    {SKELETON_CELLS.map((cell) => (
                        <span key={cell} className="cell checking" />
                    ))}
                </div>
                <div className="proj-foot">
                    <Skeleton className="h-3 w-40" />
                </div>
            </div>
        </div>
    );
}

const SKELETON_CELLS = ["a", "b", "c", "d"];

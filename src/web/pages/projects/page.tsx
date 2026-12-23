import { Fragment } from "react";
import { appContracts } from "@/shared/contracts/app";
import type { ProjectSummary } from "@/shared/contracts/app/projects";
import BreadcrumbSetter from "@/web/components/breadcrumbs-setter";
import { ErrorBlock } from "@/web/components/custom/error-block";
import { Skeleton } from "@/web/components/ui/skeleton";
import { presentFailure } from "@/web/lib/api/problem-ui";
import { useApiQuery } from "@/web/lib/api/use-api";
import { usePermissions } from "@/web/lib/permissions/use-permissions";
import { documentCookies, readProjectsView } from "@/web/lib/utils/browser-prefs.utils";
import { cn } from "@/web/lib/utils/utils";
import { ZeeliVaultConnectNotice } from "@/web/pages/project/$projectId/zeeli-vault-settings";
import { NewProjectButton } from "./new-project-button";
import { ProjectCardSkeleton } from "./project-card";
import { type ProjectApp, projectsSummary } from "./projects.utils";
import ProjectsList from "./projects-list";
import { useProjectApps } from "./use-project-apps";

const CRUMBS = [{ name: "Projects", url: "/projects" }];
const SKELETON_CARDS = ["first", "second", "third"];

/** A deleting Project's card follows its Apps as they go, and leaves once the Project has. */
const followDeletions = (projects: ProjectSummary[] | undefined) =>
    projects?.some(({ deletion }) => deletion && !deletion.stopped) ? 2_500 : false;

export default function ProjectsPage() {
    const { permissions } = usePermissions();
    const { data, error, refetch } = useApiQuery(
        appContracts.listProjects,
        {},
        {
            refetchInterval: (query) => followDeletions(query.state.data?.projects),
        },
    );
    // Each card's Apps, which change with the live statuses; still being checked until those have loaded.
    const appsByProject = useProjectApps(data?.projects);
    const isAdmin = permissions?.can.manageOrganization === true;
    const appsOf = (project: ProjectSummary): ProjectApp[] => appsByProject.get(project.id) ?? [];

    return (
        // The cards lay out on the page's own width (design-pages.css), which the sidebar's width changes.
        <div className="projects">
            <BreadcrumbSetter items={CRUMBS} />
            {data ? (
                <>
                    <ProjectsHead
                        isAdmin={isAdmin}
                        summary={projectsSummary(data.projects.length, [...appsByProject.values()].flat())}
                    />
                    <ZeeliVaultConnectNotice />
                    <ProjectsList data={data.projects} apps={appsOf} isAdmin={isAdmin} computes={data.computes} />
                </>
            ) : error ? (
                <>
                    <ProjectsHead isAdmin={isAdmin} />
                    <ErrorBlock presentation={presentFailure(error)} onRetry={refetch} />
                </>
            ) : (
                <ProjectsSkeleton isAdmin={isAdmin} />
            )}
        </div>
    );
}

/** The title, the line under it, and New Project for those who may create one. */
function ProjectsHead({ isAdmin, summary }: { isAdmin: boolean; summary?: { counts: string; failed: string[] } }) {
    return (
        <div className="page-head">
            <div className="min-w-0">
                <h1>Projects</h1>
                {summary && (
                    <p className="sub">
                        <span>{summary.counts}</span>
                        {summary.failed.map((failed) => (
                            <Fragment key={failed}>
                                <span className="sep-dot" />
                                <span className="text-danger-text">{failed}</span>
                            </Fragment>
                        ))}
                    </p>
                )}
            </div>
            {isAdmin && (
                <div className="actions">
                    <NewProjectButton />
                </div>
            )}
        </div>
    );
}

/** The page's own shape while the list loads: the head, the toolbar and a few cards or rows. */
function ProjectsSkeleton({ isAdmin }: { isAdmin: boolean }) {
    // In the view the list will open in, so a list preference does not load as cards.
    const asList = readProjectsView(documentCookies()) === "list";
    return (
        <div role="status" aria-label="Loading page">
            <div className="page-head">
                <div className="min-w-0 flex-1">
                    <h1>Projects</h1>
                    <Skeleton className="mt-2 h-4 w-48 max-w-full" />
                </div>
                {isAdmin && (
                    <div className="actions">
                        <NewProjectButton />
                    </div>
                )}
            </div>
            <div className="toolbar">
                <Skeleton className="h-control flex-1 md:w-70 md:flex-none" />
            </div>
            <div className={cn("proj-grid", asList && "as-list")}>
                {SKELETON_CARDS.map((card) => (
                    <ProjectCardSkeleton key={card} asRow={asList} />
                ))}
            </div>
        </div>
    );
}

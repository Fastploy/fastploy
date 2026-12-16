import { useShallow } from "zustand/react/shallow";
import { appContracts } from "@/shared/contracts/app";
import type { ProjectSummary } from "@/shared/contracts/app/projects";
import BreadcrumbSetter from "@/web/components/breadcrumbs-setter";
import { ErrorBlock } from "@/web/components/custom/error-block";
import { Skeleton } from "@/web/components/ui/skeleton";
import { presentFailure } from "@/web/lib/api/problem-ui";
import { useApiQuery } from "@/web/lib/api/use-api";
import { usePermissions } from "@/web/lib/permissions/use-permissions";
import { useAppStatus } from "@/web/lib/states/zustand.states";
import { ZeeliVaultConnectNotice } from "@/web/pages/project/$projectId/zeeli-vault-settings";
import { NewProjectButton } from "./new-project-button";
import { ProjectCardSkeleton } from "./project-card";
import { failedApps, type ProjectApp, projectApps, projectsSummary } from "./projects.utils";
import ProjectsList from "./projects-list";

const CRUMBS = [{ name: "Projects", url: "/projects" }];
const SKELETON_CARDS = ["first", "second", "third"];

/** A deleting Project's card follows its Apps as they go, and leaves once the Project has. */
const followDeletions = (projects: ProjectSummary[] | undefined) =>
    projects?.some(({ deletion }) => deletion && !deletion.stopped) ? 2_500 : false;

export default function ProjectsPage() {
    const { permissions } = usePermissions();
    const { data, error } = useApiQuery(
        appContracts.listProjects,
        {},
        {
            refetchInterval: (query) => followDeletions(query.state.data?.projects),
        },
    );
    // Every App's live status, so a card's cells change with each status message; undefined until they have loaded.
    const statuses = useAppStatus(
        useShallow((state) => (state.isLoading ? undefined : Array.from(state.appStatus.values()))),
    );
    const isAdmin = permissions?.can.manageOrganization === true;
    const appsOf = (project: ProjectSummary): ProjectApp[] => projectApps(project, statuses);

    return (
        // The cards lay out on the page's own width (design-pages.css), which the sidebar's width changes.
        <div className="projects">
            <BreadcrumbSetter items={CRUMBS} />
            {error ? (
                <>
                    <ProjectsHead isAdmin={isAdmin} />
                    <ErrorBlock presentation={presentFailure(error)} />
                </>
            ) : data ? (
                <>
                    <ProjectsHead isAdmin={isAdmin} summary={summaryOf(data.projects, appsOf)} />
                    <ZeeliVaultConnectNotice />
                    <ProjectsList data={data.projects} apps={appsOf} isAdmin={isAdmin} computes={data.computes} />
                </>
            ) : (
                <ProjectsSkeleton isAdmin={isAdmin} />
            )}
        </div>
    );
}

function summaryOf(projects: ProjectSummary[], appsOf: (project: ProjectSummary) => ProjectApp[]) {
    const apps = projects.map(appsOf);
    return projectsSummary(projects.length, apps.flat().length, apps.flatMap(failedApps).length);
}

/** The title, the line under it, and New Project for those who may create one. */
function ProjectsHead({ isAdmin, summary }: { isAdmin: boolean; summary?: { counts: string; failed?: string } }) {
    return (
        <div className="page-head">
            <div className="min-w-0">
                <h1>Projects</h1>
                {summary && (
                    <p className="sub">
                        <span>{summary.counts}</span>
                        {summary.failed && (
                            <>
                                <span className="sep-dot" />
                                <span className="text-danger-text">{summary.failed}</span>
                            </>
                        )}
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

/** The page's own shape while the list loads: the head, the toolbar and a row of cards. */
function ProjectsSkeleton({ isAdmin }: { isAdmin: boolean }) {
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
            <div className="proj-grid">
                {SKELETON_CARDS.map((card) => (
                    <ProjectCardSkeleton key={card} />
                ))}
            </div>
        </div>
    );
}

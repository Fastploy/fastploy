import { appContracts } from "@/shared/contracts/app";
import type { ProjectSummary } from "@/shared/contracts/app/projects";
import BreadcrumbSetter from "@/web/components/breadcrumbs-setter";
import { ErrorBlock } from "@/web/components/custom/error-block";
import PageHeader, { PageShell } from "@/web/components/custom/page-header";
import { Skeleton } from "@/web/components/ui/skeleton";
import { presentFailure } from "@/web/lib/api/problem-ui";
import { useApiQuery } from "@/web/lib/api/use-api";
import { usePermissions } from "@/web/lib/permissions/use-permissions";
import { ZeeliVaultConnectNotice } from "@/web/pages/project/$projectId/zeeli-vault-settings";
import { NewProjectButton } from "./new-project-button";
import ProjectsTable from "./projects-table";

/** A deleting Project's row follows its Apps as they go, and leaves once the Project has. */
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
    const isAdmin = permissions?.can.manageOrganization === true;

    return (
        <PageShell>
            <PageHeader title="Projects" actions={isAdmin && <NewProjectButton />} />
            <ZeeliVaultConnectNotice />
            {error ? (
                <ErrorBlock presentation={presentFailure(error)} />
            ) : data ? (
                <ProjectsTable isAdmin={isAdmin} data={data.projects} hasCompute={data.computes.length > 0} />
            ) : (
                <Skeleton className="h-40 w-full" />
            )}
            <BreadcrumbSetter items={[{ name: "Projects", url: "/projects" }]} />
        </PageShell>
    );
}

import { IconArrowLeft, IconBrandGithubFilled, IconGitBranch } from "@tabler/icons-react";
import { appContracts } from "@/shared/contracts/app";
import type { FileStackWorkspaceModel } from "@/shared/model/file-stack.model";
import { environmentPath, stackPath } from "@/shared/utils/dashboard-paths.utils";
import BreadcrumbSetter from "@/web/components/breadcrumbs-setter";
import { ErrorBlock } from "@/web/components/custom/error-block";
import PageHeader, { PageShell } from "@/web/components/custom/page-header";
import { RelativeTime } from "@/web/components/custom/relative-time";
import { Button } from "@/web/components/ui/button";
import { Link } from "@/web/components/ui/link";
import { Skeleton } from "@/web/components/ui/skeleton";
import { StatusBadge } from "@/web/components/ui/status-badge";
import { presentFailure } from "@/web/lib/api/problem-ui";
import { useApiQuery } from "@/web/lib/api/use-api";
import { projectTrail } from "@/web/shell/project-trail";
import { ProjectRedirect } from "../../project-redirect";
import StackActionButtons from "./stack-action-buttons";
import StackTabs, { StackAlerts } from "./stack-tabs";

const STACK_TABS = ["overview", "plan", "deployments", "file", "settings"] as const;

/**
 * An Environment that follows a fastploy.yaml: where the file lives, and what its latest plan waits for. An imported
 * Compose Stack has no page: its Apps live on the Project canvas.
 */
export default function StackPage({
    projectId,
    environmentId,
    stackId,
    tab,
}: {
    projectId: string;
    environmentId: string;
    stackId: string;
    tab?: string;
}) {
    const { data, error } = useApiQuery(appContracts.getStackPage, { params: { stackId } });
    if (tab !== undefined && !STACK_TABS.some((known) => known === tab))
        return <ProjectRedirect href={stackPath({ projectId, environmentId, stackId, tab: "overview" })} />;
    if (data?.kind === "imported") return <ProjectRedirect href={environmentPath(data)} />;
    // A path that names the Stack under another Project or Environment moves to the Stack's own.
    if (data && (data.stack.projectId !== projectId || data.stack.environmentId !== environmentId))
        return <ProjectRedirect href={stackPath({ ...data.stack, stackId, tab })} />;

    return (
        <PageShell>
            {error ? (
                <ErrorBlock presentation={presentFailure(error)} />
            ) : data ? (
                <StackPageContent {...data} />
            ) : (
                <Skeleton className="h-40 w-full" />
            )}
        </PageShell>
    );
}

function StackPageContent({
    stack,
    projectName,
    canWrite,
    canDelete,
}: {
    stack: FileStackWorkspaceModel;
    projectName: string;
    canWrite: boolean;
    canDelete: boolean;
}) {
    const { plan, repository } = stack;
    const appCount = stack.members.length;
    const title = `${stack.environmentName} · fastploy.yaml`;
    return (
        <>
            <PageHeader
                title={title}
                status={<StatusBadge object="stack" status={stack.lifecycleStatus} />}
                description={<StackMeta stack={stack} appCount={appCount} />}
                actions={
                    <>
                        <Button variant="outline" asChild>
                            <Link href={environmentPath(stack)}>
                                <IconArrowLeft aria-hidden="true" /> Open canvas
                            </Link>
                        </Button>
                        <StackActionButtons
                            stack={{
                                id: stack.id,
                                name: stack.name,
                                projectId: stack.projectId,
                                environmentId: stack.environmentId,
                                desiredState: stack.desiredState,
                                lifecycleStatus: stack.lifecycleStatus,
                                plan,
                                members: stack.members.map(({ id }) => ({ id })),
                                deployments: stack.deployments.map(({ status }) => ({ status })),
                            }}
                            canWrite={canWrite}
                            canDelete={canDelete}
                        />
                    </>
                }
            />
            <StackAlerts stack={stack} />
            <StackTabs stack={stack} canWrite={canWrite} />
            <BreadcrumbSetter
                items={[
                    ...projectTrail({
                        projectId: stack.projectId,
                        environmentId: stack.environmentId,
                        projectName,
                        environmentName: stack.environmentName,
                    }),
                    { name: repository.path },
                ]}
            />
        </>
    );
}

/** Where the file lives and what it last planned: the repository, branch and path, the Apps, the plan's commit. */
function StackMeta({ stack, appCount }: { stack: FileStackWorkspaceModel; appCount: number }) {
    const { repository, plan } = stack;
    return (
        <span className="stack-meta">
            <span>
                <IconBrandGithubFilled aria-hidden="true" />
                <span className="mono truncate">
                    {repository.owner}/{repository.name}
                </span>
            </span>
            <span>
                <IconGitBranch aria-hidden="true" />
                <span className="mono">{repository.branch}</span>
            </span>
            <span className="mono">{repository.path}</span>
            <span className="whitespace-nowrap">
                {appCount} {appCount === 1 ? "App" : "Apps"}
            </span>
            {plan && (
                <span className="whitespace-nowrap">
                    Planned
                    {plan.commitSha && <span className="mono">{plan.commitSha.slice(0, 7)}</span>}·
                    <RelativeTime at={plan.createdAt} />
                </span>
            )}
        </span>
    );
}

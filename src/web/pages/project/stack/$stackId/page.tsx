import { IconArrowLeft, IconBrandGithubFilled, IconGitBranch } from "@tabler/icons-react";
import { Fragment } from "react";
import { appContracts } from "@/shared/contracts/app";
import type { FileStackWorkspaceModel } from "@/shared/model/file-stack.model";
import { describeStatus } from "@/shared/status/registry";
import { environmentPath, stackPath } from "@/shared/utils/dashboard-paths.utils";
import BreadcrumbSetter from "@/web/components/breadcrumbs-setter";
import { ErrorBlock } from "@/web/components/custom/error-block";
import PageHeader, { PageShell } from "@/web/components/custom/page-header";
import { RelativeTime } from "@/web/components/custom/relative-time";
import { StatusWord } from "@/web/components/custom/status-word";
import type { WordTone } from "@/web/components/custom/status-word.utils";
import { Button } from "@/web/components/ui/button";
import { Link } from "@/web/components/ui/link";
import { Skeleton } from "@/web/components/ui/skeleton";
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
    const { data, error, refetch } = useApiQuery(appContracts.getStackPage, { params: { stackId } });
    if (tab !== undefined && !STACK_TABS.some((known) => known === tab))
        return <ProjectRedirect href={stackPath({ projectId, environmentId, stackId, tab: "overview" })} />;
    if (data?.kind === "imported") return <ProjectRedirect href={environmentPath(data)} />;
    // A path that names the Stack under another Project or Environment moves to the Stack's own.
    if (data && (data.stack.projectId !== projectId || data.stack.environmentId !== environmentId))
        return <ProjectRedirect href={stackPath({ ...data.stack, stackId, tab })} />;

    return (
        <PageShell>
            {data ? (
                <StackPageContent {...data} />
            ) : error ? (
                <ErrorBlock presentation={presentFailure(error, { thing: "Stack" })} onRetry={refetch} />
            ) : (
                <StackSkeleton />
            )}
        </PageShell>
    );
}

const SKELETON_ROWS = ["first", "second", "third"];

/** The page's shape while it loads: the title over the file's facts, the actions, the tabs, then the Stack's Apps. */
function StackSkeleton() {
    return (
        <div className="contents" role="status" aria-label="Loading the Stack">
            <div className="flex flex-col gap-4 md:flex-row md:items-end md:gap-6">
                <div className="min-w-0 flex-1">
                    <Skeleton className="h-7 w-72 max-w-full" />
                    <Skeleton className="mt-2 h-4 w-96 max-w-full" />
                </div>
                <div className="flex gap-2">
                    <Skeleton className="h-8 w-28" />
                    <Skeleton className="h-8 w-20" />
                </div>
            </div>
            <div>
                <Skeleton className="h-8 w-80 max-w-full" />
                <Skeleton className="mt-8 h-4 w-36" />
                <div className="list-group st-apps mt-3">
                    {SKELETON_ROWS.map((row) => (
                        <div key={row} className="row">
                            <Skeleton className="mark" />
                            <div className="grow space-y-2">
                                <Skeleton className="h-3.5 w-32" />
                                <Skeleton className="h-3 w-48 max-w-full" />
                            </div>
                            <Skeleton className="h-3 w-16" />
                        </div>
                    ))}
                </div>
            </div>
        </div>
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
                className="md:items-end"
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

/**
 * Where the file lives and what it last synced, one fact after another: the repository, branch and path, the Apps, the
 * commit its plan read, and the Stack's state while it isn't simply running.
 */
function StackMeta({ stack, appCount }: { stack: FileStackWorkspaceModel; appCount: number }) {
    const { repository, plan } = stack;
    const facts = [
        <a
            key="repository"
            className="repo"
            href={`https://github.com/${repository.owner}/${repository.name}`}
            target="_blank"
            rel="noreferrer"
        >
            <IconBrandGithubFilled aria-hidden="true" className="size-3.5 shrink-0" />
            <span className="mono truncate">
                {repository.owner}/{repository.name}
            </span>
        </a>,
        <span key="branch">
            <IconGitBranch aria-hidden="true" className="size-3.5 shrink-0" />
            <span className="mono">{repository.branch}</span>
        </span>,
        <span key="path" className="mono">
            {repository.path}
        </span>,
        <span key="apps" className="whitespace-nowrap">
            {appCount} {appCount === 1 ? "App" : "Apps"}
        </span>,
    ];
    if (plan)
        facts.push(
            <span key="synced" className="whitespace-nowrap">
                Synced
                {plan.commitSha && <span className="mono">{plan.commitSha.slice(0, 7)}</span>}·
                <RelativeTime at={plan.createdAt} />
            </span>,
        );
    if (stack.lifecycleStatus !== "RUNNING")
        facts.push(
            <StatusWord key="state" tone={STATE_TONE[stack.lifecycleStatus] ?? "warn"}>
                {describeStatus("stack", stack.lifecycleStatus).label}
            </StatusWord>,
        );
    return (
        <span className="stack-meta">
            {facts.map((fact, index) => (
                <Fragment key={fact.key}>
                    {index > 0 && <span className="sep-dot" aria-hidden="true" />}
                    {fact}
                </Fragment>
            ))}
        </span>
    );
}

/** A Stack's state word beside its facts: quiet while nothing runs, red once its last change failed. */
const STATE_TONE: Record<string, WordTone> = { IDLE: "off", STOPPED: "off", ERROR: "danger" };

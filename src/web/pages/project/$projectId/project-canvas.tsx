import { useQueryClient } from "@tanstack/react-query";
import { notFound } from "@tanstack/react-router";
import { type ReactNode, useEffect, useLayoutEffect, useMemo } from "react";
import { toast } from "sonner";
import type { OutputOf } from "@/shared/api/client";
import { keys } from "@/shared/api/keys";
import { ApiProblem } from "@/shared/api/problem";
import { appContracts } from "@/shared/contracts/app";
import { isDeleting } from "@/shared/status/registry";
import { environmentPath, projectPath, stackPath } from "@/shared/utils/dashboard-paths.utils";
import BreadcrumbSetter from "@/web/components/breadcrumbs-setter";
import { ErrorBlock } from "@/web/components/custom/error-block";
import { CanvasSkeleton } from "@/web/components/custom/route-skeleton";
import { Kbd } from "@/web/components/ui/kbd";
import { presentFailure } from "@/web/lib/api/problem-ui";
import { useApiQuery } from "@/web/lib/api/use-api";
import { wasDeletedHere } from "@/web/lib/hooks/use-delete-app";
import { useSearchParams } from "@/web/lib/hooks/use-search-params";
import { usePermissions } from "@/web/lib/permissions/use-permissions";
import { ProjectRedirect } from "../project-redirect";
import { CanvasBackupsProvider } from "./canvas-facts";
import CreateProjectActions from "./create-project-actions";
import EnvironmentSwitcher from "./environment-switcher";
import ProjectOverview from "./project-overview";

type Canvas = OutputOf<typeof appContracts.getProjectCanvas>;

/** Apps being deleted, on their own or with their Stack, leave the canvas once they are gone, and a failed one says why. */
const followDeletions = (canvas: Canvas | undefined) =>
    canvas &&
    (canvas.apps.some(isDeleting) || canvas.stacks.some(({ lifecycleStatus }) => lifecycleStatus === "DELETING"))
        ? 2_500
        : false;

/**
 * One Environment of a Project, read through the API: the canvas or its list, the Environment switcher and the New
 * menu. The open App's panel arrives as `appContent`, shown only for an App the canvas lists.
 */
export default function ProjectCanvas({
    projectId,
    environmentId,
    appId,
    appContent,
}: {
    projectId: string;
    environmentId?: string;
    appId?: string;
    appContent?: ReactNode;
}) {
    const search = useSearchParams();
    const {
        data: canvas,
        error,
        refetch,
        isPlaceholderData,
    } = useApiQuery(
        appContracts.getProjectCanvas,
        { params: { projectId }, query: environmentId ? { environmentId } : {} },
        { refetchInterval: (query) => followDeletions(query.state.data), placeholderData: (previous) => previous },
    );
    const selectedApp = appId ? canvas?.apps.find(({ id }) => id === appId) : undefined;
    // The previous Environment's canvas, shown while the next one loads, says nothing about where to go.
    const settled = isPlaceholderData ? undefined : canvas;
    const leaveFor = leavingFor(settled, { environmentId, appId, appShown: selectedApp !== undefined, search });
    // The canvas's ground stays while the redirect opens the Environment's path, so the frame never blanks.
    if (leaveFor)
        return (
            <>
                <CanvasSkeleton />
                {!environmentId && settled && <SeedEnvironmentCanvas canvas={settled} />}
                {appId && !settled?.project.deletionRequested && <AppGoneToast appId={appId} />}
                <ProjectRedirect href={leaveFor} />
            </>
        );

    // Another Organization's Project, one the person may not read, and one without Environments are not found.
    if (error instanceof ApiProblem && error.status === 404) throw notFound();
    if (!canvas)
        return error ? (
            <ErrorBlock presentation={presentFailure(error)} onRetry={refetch} className="m-6" />
        ) : (
            <CanvasSkeleton />
        );
    const environment = canvas.environments.find(({ id }) => id === canvas.environmentId);
    if (!environment) throw notFound();
    return (
        <EnvironmentCanvas
            canvas={canvas}
            environment={environment}
            projectId={projectId}
            selectedAppId={selectedApp?.id}
            appContent={selectedApp && appContent}
        />
    );
}

/** The canvas of one Environment the API answered, with its switcher, the New menu and the top bar's trail. */
function EnvironmentCanvas({
    canvas,
    environment,
    projectId,
    selectedAppId,
    appContent,
}: {
    canvas: Canvas;
    environment: Canvas["environments"][number];
    projectId: string;
    selectedAppId?: string;
    appContent?: ReactNode;
}) {
    const { permissions } = usePermissions();
    const canManage = permissions?.can.manageOrganization === true;
    return (
        <CanvasBackupsProvider value={canvas.backups}>
            <ProjectOverview
                key={environment.id}
                apps={canvas.apps}
                connections={canvas.connections}
                stacks={canvas.stacks}
                projectId={projectId}
                projectName={canvas.project.name}
                pendingChanges={canvas.pendingChanges}
                environmentId={environment.id}
                environmentName={environment.name}
                githubInstallations={canvas.githubInstallations}
                selectedAppId={selectedAppId}
                environmentSwitcher={
                    <EnvironmentSwitcher
                        key="environment-switcher"
                        projectId={projectId}
                        project={canvas.project}
                        environments={canvas.environments}
                        computeResources={canvas.computes}
                        selectedEnvironmentId={environment.id}
                        canManage={canManage}
                        zeeliVaultLink={canvas.zeeliVaultLink}
                        githubInstallations={canvas.githubInstallations}
                        fileStackHref={fileStackHref(canvas.stacks)}
                    />
                }
                createActions={
                    permissions?.canCreateApp(projectId) && (
                        <CreateProjectActions
                            key="create-actions"
                            target={{
                                projectId,
                                environmentId: environment.id,
                                environmentName: environment.name,
                            }}
                            githubInstallations={canvas.githubInstallations}
                            templates={canvas.templates}
                            canConnectGitHub={canManage}
                            trigger={{
                                label: "New",
                                tip: (
                                    <>
                                        Add to this Environment <Kbd>N</Kbd>
                                    </>
                                ),
                            }}
                        />
                    )
                }
                appContent={appContent}
            />
            <ProjectTrail project={canvas.project} />
        </CanvasBackupsProvider>
    );
}

/** The page of the fastploy.yaml the Environment follows; an imported Compose Stack has none. */
function fileStackHref(stacks: Canvas["stacks"]) {
    const stack = stacks.find(({ configurationMode }) => configurationMode === "FILE");
    return stack && stackPath({ ...stack, stackId: stack.id });
}

/**
 * A Project's path reads its default Environment's canvas, then redirects to that Environment's path. The answer is
 * the same canvas, so it is kept under that Environment's key too: the redirect draws it at once instead of reading it
 * again behind a second loading state. It renders before the redirect, so its layout effect runs before the redirect's.
 */
function SeedEnvironmentCanvas({ canvas }: { canvas: Canvas }) {
    const queryClient = useQueryClient();
    useLayoutEffect(() => {
        if (!canvas.environmentId) return;
        const input = { params: { projectId: canvas.project.id }, query: { environmentId: canvas.environmentId } };
        const key = keys.of(appContracts.getProjectCanvas, input);
        if (queryClient.getQueryData(key) === undefined) queryClient.setQueryData(key, canvas);
    }, [queryClient, canvas]);
    return null;
}

/** Projects, then this Project with every other one a click away, as the top bar's trail. */
function ProjectTrail({ project }: { project: { id: string; name: string } }) {
    const { data } = useApiQuery(appContracts.listProjectNames, {});
    const others = data?.projects;
    const items = useMemo(
        () => [
            { name: "Projects", url: "/projects" },
            {
                name: project.name,
                dropdownItems: (others ?? [project]).map(({ id, name }) => ({
                    name,
                    url: projectPath(id),
                    active: id === project.id,
                })),
            },
        ],
        [project, others],
    );
    return <BreadcrumbSetter items={items} />;
}

/**
 * Says the App an address named isn't here as the canvas leaves it, as an old link to a deleted App's logs does; once,
 * as the toast's ID keeps a second render from stacking another. Someone who just deleted it already reads that it is
 * deleted.
 */
function AppGoneToast({ appId }: { appId: string }) {
    useEffect(() => {
        if (wasDeletedHere(appId)) return;
        toast.error("That App isn't here", {
            id: `app-gone:${appId}`,
            description: "It was deleted, or it's in another Environment.",
        });
    }, [appId]);
    return null;
}

/**
 * Where the canvas sends people instead: a Project being deleted to the Projects page, which says so until it is
 * gone; a Project's path, or an Environment it does not have, to the Environment the canvas shows, keeping the query;
 * and an App deleted while its panel was open, or a stale link to one, to the canvas without the panel.
 */
function leavingFor(
    canvas: Canvas | undefined,
    route: { environmentId?: string; appId?: string; appShown: boolean; search: URLSearchParams },
) {
    if (!canvas) return undefined;
    if (canvas.project.deletionRequested) return "/projects";
    if (!canvas.environmentId) return undefined;
    const path = environmentPath({ projectId: canvas.project.id, environmentId: canvas.environmentId });
    if (route.environmentId !== canvas.environmentId) return `${path}${queryOf(route.search)}`;
    if (!route.appId || route.appShown) return undefined;
    const search = new URLSearchParams(route.search);
    search.delete("logs");
    return `${path}${queryOf(search)}`;
}

const queryOf = (search: URLSearchParams) => (search.size ? `?${search}` : "");

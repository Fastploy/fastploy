import {
    IconChartAreaFilled as Activity,
    IconChevronDown as ChevronDown,
    IconCopyFilled as Copy,
    IconArrowUpRight as ExternalLink,
    IconDotsFilled as MoreHorizontal,
    IconPencilFilled as Pencil,
    IconPlayerPlayFilled as Play,
    IconRefresh as Redeploy,
    IconRotateClockwise as Restart,
    IconTerminal2Filled as ShellIcon,
    IconPlayerStopFilled as Square,
    IconTrashFilled as Trash,
} from "@tabler/icons-react";
import { useQueryClient } from "@tanstack/react-query";
import { useNavigate } from "@tanstack/react-router";
import { useState } from "react";
import { toast } from "sonner";
import { appContracts } from "@/shared/contracts/app";
import { projectsKey } from "@/shared/contracts/app/projects";
import type { AppExtendedModel } from "@/shared/model/app-extended.model";
import { isDeleting } from "@/shared/status/registry";
import { environmentPath } from "@/shared/utils/dashboard-paths.utils";
import { isConfiguredSource, isGitSource } from "@/shared/utils/git-source.utils";
import { ProductIcon } from "@/web/components/custom/product-icons";
import { Button } from "@/web/components/ui/button";
import {
    DropdownMenu,
    DropdownMenuContent,
    DropdownMenuItem,
    DropdownMenuLabel,
    DropdownMenuSeparator,
    DropdownMenuTrigger,
} from "@/web/components/ui/dropdown-menu";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/web/components/ui/tooltip";
import { useApiMutation, useApiQuery } from "@/web/lib/api/use-api";
import { useDeployApp } from "@/web/lib/hooks/use-deploy-app";
import { usePermissions } from "@/web/lib/permissions/use-permissions";
import { useAppStatus, useConfirmDialog, useDeploymentActivity, useInputDialog } from "@/web/lib/states/zustand.states";
import { Toast } from "@/web/lib/utils/toast.utils";
import { cn } from "@/web/lib/utils/utils";
import { useCreateAppFlow } from "../../$projectId/edit-app-dialog";
import { AppEventsDialog } from "./app-events-dialog";
import { deployButton } from "./deploy-button.utils";
import { ShellDialog } from "./overview/shell-dialog";
import { useCancelDeployment } from "./use-cancel-deployment";

const STOPPABLE = ["BUILDING", "DEPLOYED", "ERROR", "DEPLOYING", "PENDING"];
const RUNNING = ["BUILDING", "DEPLOYING", "PENDING"];

/** Deletes an App once confirmed, then leaves it: for the canvas with `onDeleted`, else for its Environment. */
function useDeleteApp(app: AppExtendedModel, onDeleted?: () => void) {
    const navigate = useNavigate();
    const queryClient = useQueryClient();
    const confirmDelete = useConfirmDelete();
    const removeActivitiesForApp = useDeploymentActivity((state) => state.removeActivitiesForApp);
    const deletion = useApiMutation(appContracts.deleteApp, { problems: "caller" });
    // Deleting is not reversible, so this one asks first; an App that holds data asks for its name.
    return async () => {
        if (!(await confirmDelete(app))) return;
        const deleted = await Toast.fromMutation(
            () => deletion.mutateAsync({ params: { appId: app.id } }).then(() => true),
            `${app.name} deleted`,
            `Deleting ${app.name}…`,
        );
        if (deleted) {
            removeActivitiesForApp(app.id);
            if (onDeleted) onDeleted();
            else await navigate({ href: environmentPath(app) });
            return;
        }
        // A failed deletion stays on the App with its reason, and the menu offers to retry it.
        await Promise.all([
            queryClient.invalidateQueries({ queryKey: projectsKey() }),
            queryClient.invalidateQueries({ queryKey: ["app", "apps", app.id] }),
        ]);
    };
}

/**
 * What someone may do to an App right now, and how. Shared by the header, its menu, and the canvas's right-click menu.
 * `managedBy` names the fastploy.yaml Stack that declares the App, which only the file can remove.
 */
function useAppActions(app: AppExtendedModel, onDeleted?: () => void, managedBy?: string) {
    const { permissions } = usePermissions();
    const hasWriteAccess = permissions?.canWriteApp(app.id, app.projectId) === true;
    const canDelete = permissions?.canDeleteApp(app.projectId) === true;
    const remove = useDeleteApp(app, onDeleted);
    const appSourceIsConfigured = isConfiguredSource(app);
    const liveStatus = useAppStatus((state) => state.appStatus.get(app.id));
    const deploymentStatus = liveStatus?.deploymentStatus ?? "UNKNOWN";
    const deploymentRunning = RUNNING.includes(deploymentStatus);
    const hasDeployment = liveStatus?.hasDeployment ?? false;
    const deleting = isDeleting(app);
    const cancel = useCancelRunning(app.id, hasWriteAccess);

    const rename = useCreateAppFlow(app.projectId, app.environmentId, app);
    const deployApp = useDeployApp();
    // Stopped is what someone asked for, and what a deploy keeps; the live status may still read otherwise.
    const stopped = app.desiredState === "STOPPED";
    const lifecycle = lifecycleActions(deploymentStatus, hasWriteAccess && hasDeployment, stopped);
    const confirmStoppedDeploy = useConfirmStoppedDeploy();
    const deploy = async (forceBuild = false) => {
        // A stopped App stays stopped through a deploy, so say so before it looks like nothing happened.
        if (stopped && !(await confirmStoppedDeploy(app.name))) return;
        await deployApp(
            {
                id: app.id,
                name: app.name,
                projectId: app.projectId,
                projectName: app.project.name,
                environmentId: app.environmentId,
            },
            forceBuild,
        );
    };

    const lifecycleChange = useLifecycleChange(app.id);
    const start = () => lifecycleChange.start();
    const restart = () => lifecycleChange.restart();
    const stop = () => lifecycleChange.stop();

    const copyId = async () => {
        await navigator.clipboard.writeText(app.id);
        toast.success("App ID copied");
    };

    return {
        hasWriteAccess,
        hasDeployment,
        deploymentRunning,
        canDeploy: hasWriteAccess && appSourceIsConfigured && !deploymentRunning && !deleting,
        cancel,
        canRebuild: app.appType === "APP" && isGitSource(app.sourceType),
        ...lifecycle,
        canRename: hasWriteAccess && !app.deletionStatus,
        canDelete: canDelete && !deleting,
        managedBy,
        deploy,
        start,
        restart,
        stop,
        rename,
        remove,
        copyId,
    };
}

/**
 * Cancels the Deployment the App's live status shows queued, building or rolling out; undefined when there is
 * none, or for someone who may not.
 */
function useCancelRunning(appId: string, canWrite: boolean) {
    const cancelDeployment = useCancelDeployment();
    const live = useAppStatus((state) => state.appStatus.get(appId));
    const deploymentId = live?.deploymentId;
    if (!canWrite || !deploymentId || !RUNNING.includes(live.deploymentStatus)) return undefined;
    return () => cancelDeployment(appId, { deploymentId, status: live.deploymentStatus });
}

/** Start, restart and stop through the API, each with its toast; stopping offers the way back. */
function useLifecycleChange(appId: string) {
    const input = { params: { appId } };
    const startMutation = useApiMutation(appContracts.startApp, { problems: "caller" });
    const restartMutation = useApiMutation(appContracts.restartApp, { problems: "caller" });
    const stopMutation = useApiMutation(appContracts.stopApp, { problems: "caller" });
    const start = () => Toast.fromMutation(() => startMutation.mutateAsync(input), "App started");
    return {
        start,
        restart: () => Toast.fromMutation(() => restartMutation.mutateAsync(input), "Restarting App"),
        // Stopping is reversible, so it happens at once and the toast offers the way back.
        stop: () =>
            Toast.fromMutation(() => stopMutation.mutateAsync(input), "App stopped", undefined, {
                action: () => ({ label: "Undo", onClick: () => void start() }),
            }),
    };
}

/**
 * What deploying the App now would change and which commits it runs and could run, read again whenever the App
 * changes, as when a Deployment starts or ends, a Start or a save. It stays live while a Deployment runs, so the
 * button is right the moment one ends. Undefined while it loads.
 */
function useDeployState(app: AppExtendedModel) {
    const { permissions } = usePermissions();
    const { data } = useApiQuery(
        appContracts.getDeployState,
        { params: { appId: app.id } },
        { enabled: permissions?.canWriteApp(app.id, app.projectId) === true },
    );
    return data;
}

/** A database is deleted as one, in its own words. */
function deleteWords({ appType }: Pick<AppExtendedModel, "appType">) {
    const what = appType === "APP" ? "App" : "database";
    return {
        action: `Delete ${what}`,
        consequence: `Deletes the ${what} at once with its domains, Volumes, backup schedules and Backups. This can't be undone.`,
    };
}

/** Deleting an App can take its data with it, so it always asks for the App's name. */
function useConfirmDelete() {
    const openInputDialog = useInputDialog((state) => state.openInputDialog);
    return async (app: AppExtendedModel) => {
        const retry = app.deletionStatus === "FAILED";
        const words = deleteWords(app);
        const typed = await openInputDialog({
            title: retry ? `Retry deleting ${app.name}?` : `Delete ${app.name}?`,
            description: words.consequence,
            okButton: retry ? "Retry deletion" : words.action,
            destructive: true,
            fieldName: `Enter ${app.name} to confirm`,
            placeholder: app.name,
            confirmationValue: app.name,
        });
        return typed === app.name;
    };
}

/** Deploying a stopped App keeps it stopped; Start in the App's menu runs it. */
function useConfirmStoppedDeploy() {
    const openConfirmDialog = useConfirmDialog((state) => state.openConfirmDialog);
    return (name: string) =>
        openConfirmDialog({
            title: `${name} is stopped`,
            description: "The deploy keeps it stopped. Start the App from its menu to run the new version.",
            okButton: "Deploy and keep stopped",
        });
}

/**
 * Start a stopped App, stop, restart or open a shell in a running one: only once it has a Deployment and for writers.
 * A stopped App offers Start whatever its live status says, such as a deploy that keeps it stopped.
 */
function lifecycleActions(deploymentStatus: string, deployed: boolean, stopped: boolean) {
    const canStart = deployed && (stopped || deploymentStatus === "SHUTDOWN");
    return {
        canStart,
        canStop: deployed && !canStart && STOPPABLE.includes(deploymentStatus),
        canRestart: deployed && !stopped && deploymentStatus === "DEPLOYED",
        // A shell needs a running Replica, which a stopped App doesn't have.
        canOpenShell: deployed && !stopped,
    };
}

type AppActions = ReturnType<typeof useAppActions>;

/** Start, Restart or Stop, Rename, Copy ID, and Delete: the same list in the header's menu and on right-click. */
function AppMenuItems({ actions, onViewEvents }: { actions: AppActions; onViewEvents?: () => void }) {
    const { canStart, canRestart, canStop, canRename } = actions;
    return (
        <>
            {canRestart && (
                <DropdownMenuItem onSelect={() => void actions.restart()}>
                    <Restart /> Restart App
                </DropdownMenuItem>
            )}
            {canStart && (
                <DropdownMenuItem tone="success" onSelect={() => void actions.start()}>
                    <Play /> Start App
                </DropdownMenuItem>
            )}
            {canStop && (
                <DropdownMenuItem tone="destructive" onSelect={() => void actions.stop()}>
                    <Square /> Stop App
                </DropdownMenuItem>
            )}
            {(canStart || canStop) && <DropdownMenuSeparator />}
            {canRename && (
                <DropdownMenuItem onSelect={() => void actions.rename()}>
                    <Pencil /> Rename App
                </DropdownMenuItem>
            )}
            {onViewEvents && (
                <DropdownMenuItem onSelect={onViewEvents}>
                    <Activity /> View events
                </DropdownMenuItem>
            )}
            <DropdownMenuItem onSelect={() => void actions.copyId()}>
                <Copy /> Copy App ID
            </DropdownMenuItem>
            <DeleteItem actions={actions} />
        </>
    );
}

/** Delete, or, for an App a fastploy.yaml declares, why it is deleted from the file instead. */
function DeleteItem({ actions }: { actions: AppActions }) {
    if (!actions.canDelete) return null;
    return (
        <>
            <DropdownMenuSeparator />
            {actions.managedBy ? (
                <DropdownMenuItem disabled>
                    <Trash />
                    <span>
                        <span className="block">Delete App</span>
                        <span className="block text-copy-13 text-muted-foreground">
                            Remove it from fastploy.yaml in {actions.managedBy} first.
                        </span>
                    </span>
                </DropdownMenuItem>
            ) : (
                <DropdownMenuItem tone="destructive" onSelect={() => void actions.remove()}>
                    <Trash /> Delete App
                </DropdownMenuItem>
            )}
        </>
    );
}

/**
 * The App header's actions: one deploy button, with a rebuild behind its chevron, and a menu for
 * everything else. Start and Stop never show side by side — the menu offers whichever applies.
 * Mirrors StackActionButtons.
 *
 * On the Project canvas the orange Deploy belongs to the Project's pending changes, so there the
 * App's own deploy is `secondary`: outlined, and named for its scope.
 */
/** A deploy offered outside the header: what its button says, and the deploy itself. */
export type AppDeploy = { label: string; run: () => void };

/**
 * The header's deploy for another place to offer it, with the same guards (a configured source, nothing running or
 * being deleted, the stopped-App prompt) and the label that says what it deploys. Undefined when it can't run now.
 */
export function useAppDeploy(app: AppExtendedModel): AppDeploy | undefined {
    const actions = useAppActions(app);
    const deployState = useDeployState(app);
    if (!actions.hasWriteAccess || !actions.canDeploy) return undefined;
    return { label: deployButton(app, actions.hasDeployment, deployState).label, run: () => void actions.deploy() };
}

export default function AppActionButtons({
    app,
    emphasis = "primary",
    compact = false,
    onDeleted,
    managedBy,
}: {
    app: AppExtendedModel;
    emphasis?: "primary" | "secondary";
    /** The small buttons of the canvas panel's head, which sit beside its 28 px icon buttons. */
    compact?: boolean;
    onDeleted?: () => void;
    /** The fastploy.yaml Stack that declares the App. */
    managedBy?: string;
}) {
    const [eventsOpen, setEventsOpen] = useState(false);
    const actions = useAppActions(app, onDeleted, managedBy);
    const { hasWriteAccess, cancel } = actions;

    return (
        <div className="flex items-center gap-2">
            {cancel && (
                <Button variant="outline" size={compact ? "sm" : "default"} onClick={() => void cancel()}>
                    <Square /> Cancel deployment
                </Button>
            )}
            {hasWriteAccess && !cancel && (
                <DeployButton app={app} actions={actions} secondary={emphasis === "secondary"} compact={compact} />
            )}
            {actions.canOpenShell && !isDeleting(app) && (
                <Tooltip>
                    <ShellDialog appId={app.id} appName={app.name}>
                        <TooltipTrigger asChild>
                            <Button variant="outline" size={compact ? "icon-sm" : "icon"} aria-label="Open shell">
                                <ShellIcon />
                            </Button>
                        </TooltipTrigger>
                    </ShellDialog>
                    <TooltipContent>Shell: run commands in the App's container</TooltipContent>
                </Tooltip>
            )}
            <DropdownMenu modal={false}>
                <DropdownMenuTrigger asChild>
                    <Button variant="outline" size={compact ? "icon-sm" : "icon"} aria-label="App actions">
                        <MoreHorizontal />
                    </Button>
                </DropdownMenuTrigger>
                <DropdownMenuContent align="end" className="w-52">
                    <AppMenuItems actions={actions} onViewEvents={() => setEventsOpen(true)} />
                </DropdownMenuContent>
            </DropdownMenu>
            <AppEventsDialog app={app} open={eventsOpen} onOpenChange={setEventsOpen} />
        </div>
    );
}

/** The deploy button, named for what it does with a tooltip that says how, and a rebuild behind its chevron. */
function DeployButton({
    app,
    actions,
    secondary,
    compact,
}: {
    app: AppExtendedModel;
    actions: AppActions;
    secondary: boolean;
    compact: boolean;
}) {
    const deployState = useDeployState(app);
    const button = deployButton(app, actions.hasDeployment, deployState);
    const variant = secondary ? "outline" : "brand";
    return (
        <div className="flex items-center">
            <Tooltip>
                <TooltipTrigger asChild>
                    <Button
                        variant={variant}
                        size={compact ? "sm" : "default"}
                        className={actions.canRebuild ? "rounded-r-none" : undefined}
                        disabled={!actions.canDeploy}
                        onClick={() => void actions.deploy()}
                    >
                        {/* Running the same again is a refresh; anything new is a rocket. */}
                        {button.label === "Redeploy" ? <Redeploy /> : <ProductIcon.deployment />} {button.label}
                    </Button>
                </TooltipTrigger>
                <TooltipContent className="max-w-72">{button.description}</TooltipContent>
            </Tooltip>
            {actions.canRebuild && (
                <DropdownMenu>
                    <DropdownMenuTrigger asChild>
                        <Button
                            variant={variant}
                            size={compact ? "icon-sm" : "icon"}
                            aria-label="More deploy options"
                            className={cn(
                                "w-7 rounded-l-none",
                                secondary ? "-ml-px" : "border-l border-brand-foreground/25",
                            )}
                            disabled={!actions.canDeploy}
                        >
                            <ChevronDown />
                        </Button>
                    </DropdownMenuTrigger>
                    <DropdownMenuContent align="end" className="w-56">
                        <DropdownMenuItem onClick={() => void actions.deploy(true)}>
                            <ProductIcon.build />
                            <span>
                                <span className="block">Rebuild and deploy</span>
                                <span className="block text-copy-13 text-muted-foreground">
                                    Builds the latest commit again.
                                </span>
                            </span>
                        </DropdownMenuItem>
                    </DropdownMenuContent>
                </DropdownMenu>
            )}
        </div>
    );
}

/**
 * The canvas's right-click menu for an App, opened where the pointer is: open it, deploy it, and
 * the rest of the header's menu.
 */
export function AppContextMenu({
    app,
    position,
    onOpenApp,
    onClose,
    onDeleted,
    managedBy,
}: {
    app: AppExtendedModel;
    position: { x: number; y: number };
    onOpenApp: () => void;
    onClose: () => void;
    onDeleted: () => void;
    managedBy?: string;
}) {
    const actions = useAppActions(app, onDeleted, managedBy);
    return (
        <DropdownMenu open onOpenChange={(open) => !open && onClose()} modal={false}>
            <DropdownMenuTrigger asChild>
                <span
                    aria-hidden="true"
                    className="pointer-events-none fixed size-0"
                    style={{ left: position.x, top: position.y }}
                />
            </DropdownMenuTrigger>
            <DropdownMenuContent align="start" side="bottom" sideOffset={2} className="w-56">
                <DropdownMenuLabel className="truncate">{app.name}</DropdownMenuLabel>
                <DropdownMenuItem onSelect={onOpenApp}>
                    <ExternalLink /> Open App
                </DropdownMenuItem>
                {actions.cancel ? (
                    <DropdownMenuItem tone="destructive" onSelect={() => void actions.cancel?.()}>
                        <Square /> Cancel deployment
                    </DropdownMenuItem>
                ) : (
                    actions.hasWriteAccess && (
                        <DropdownMenuItem disabled={!actions.canDeploy} onSelect={() => void actions.deploy()}>
                            <ProductIcon.deployment /> {deployButton(app, actions.hasDeployment).label}
                        </DropdownMenuItem>
                    )
                )}
                <DropdownMenuSeparator />
                <AppMenuItems actions={actions} />
            </DropdownMenuContent>
        </DropdownMenu>
    );
}

/** The last section of an App's Settings: deleting it, or why only its fastploy.yaml can. */
export function AppDangerZone({ app, managedBy }: { app: AppExtendedModel; managedBy?: string }) {
    const actions = useAppActions(app, undefined, managedBy);
    return (
        <div className="flex items-center justify-between gap-4 max-md:flex-wrap">
            <div className="stack-2 min-w-0 flex-1">
                <span>Delete {app.name}</span>
                <span>
                    {managedBy ? `Remove it from fastploy.yaml in ${managedBy} first.` : deleteWords(app).consequence}
                </span>
            </div>
            <Button
                type="button"
                variant="destructive"
                size="sm"
                className="shrink-0"
                disabled={!actions.canDelete || Boolean(managedBy)}
                onClick={() => void actions.remove()}
            >
                <Trash /> {deleteWords(app).action}
            </Button>
        </div>
    );
}

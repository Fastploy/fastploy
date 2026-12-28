import {
    IconAlertCircleFilled,
    IconChevronDown,
    IconCircleCheckFilled,
    IconListCheckFilled,
    IconTrashFilled,
    IconX,
} from "@tabler/icons-react";
import { type ReactNode, useEffect, useEffectEvent, useState } from "react";
import { useShallow } from "zustand/react/shallow";
import { appContracts } from "@/shared/contracts/app";
import type { PendingAppChange } from "@/shared/contracts/app/projects";
import type { AppExtendedModel } from "@/shared/model/app-extended.model";
import { describeStatus } from "@/shared/status/registry";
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
import { Loader } from "@/web/components/ui/loader";
import { MenuFilterField, useMenuFilter } from "@/web/components/ui/menu-filter";
import { useApiMutation } from "@/web/lib/api/use-api";
import { useAppStatus, useConfirmDialog, useDeploymentActivity } from "@/web/lib/states/zustand.states";
import { Toast } from "@/web/lib/utils/toast.utils";
import { cn } from "@/web/lib/utils/utils";
import { NodeMark } from "./node-mark";
import {
    appCount,
    cancellable,
    deployable,
    type EntryState,
    entryState,
    isDeployShortcut,
    type Run,
    type RunEntry,
    runProgress,
} from "./project-deploy-bar.utils";
import { ReviewChangesDialog, useStagedChanges } from "./project-deploy-review";

const DONE_VISIBLE_MS = 5000;
const NONE_EXCLUDED: ReadonlySet<string> = new Set();

const STATE_DOT: Record<EntryState, string> = {
    queued: "bg-muted-foreground/60",
    active: "bg-info animate-pulse",
    live: "bg-success",
    failed: "bg-danger",
    cancelled: "bg-muted-foreground",
};

const ENTRY_STATE_TEXT: Record<Exclude<EntryState, "active">, string> = {
    live: "Running",
    failed: "Failed · View logs",
    queued: "Queued",
    cancelled: "Cancelled",
};

/**
 * Cancels the run's deploys that have not ended, after asking: queued and building ones never roll out, and one
 * rolling out goes back to the version that ran before.
 */
async function cancelRun(
    cancel: (input: { params: { appId: string; deploymentId: string } }) => Promise<unknown>,
    run: Run,
    states: EntryState[],
) {
    const targets = cancellable(run, states);
    if (targets.length === 0) return;
    const one = targets.length === 1;
    const confirmed = await useConfirmDialog.getState().openConfirmDialog({
        title: one ? `Cancel the deploy of ${targets[0].name}?` : `Cancel ${targets.length} deploys?`,
        description: "Deploys not live yet stop, and one rolling out goes back to the version that ran before.",
        okButton: one ? "Cancel deploy" : "Cancel deploys",
        cancelButton: "Keep deploying",
        destructive: true,
    });
    if (!confirmed) return;
    await Toast.fromMutation(
        () => Promise.all(targets.map(({ appId, deploymentId }) => cancel({ params: { appId, deploymentId } }))),
        one ? "Deploy cancelled" : "Deploys cancelled",
        "Cancelling…",
    );
}

/** Shows each started deploy on cards and in the activity list at once, before its first status. */
function announceStartedDeploys(
    entries: RunEntry[],
    identity: { projectId: string; projectName: string; environmentId: string },
    startedAt: string,
) {
    const activity = useDeploymentActivity.getState();
    for (const { appId, name, deploymentId, error } of entries) {
        if (error || !deploymentId || !appId) continue;
        const current = useAppStatus.getState().appStatus.get(appId);
        if (current?.deploymentId === deploymentId) {
            activity.syncStatus(current);
            continue;
        }
        const app = { ...identity, appId, appName: name };
        useAppStatus.getState().updateAppStatus({
            ...app,
            deploymentStatus: "PENDING",
            hasDeployment: true,
            deploymentId,
            deploymentStartedAt: startedAt,
        });
        activity.startActivity({ ...app, deploymentId, status: "PENDING", startedAt });
    }
}

function RunEntryItem({
    entry,
    state,
    onOpenDeployment,
}: {
    entry: RunEntry;
    state: EntryState;
    onOpenDeployment: (appId: string, deploymentId?: string) => void;
}) {
    const deploymentStatus = useAppStatus((store) =>
        entry.appId ? store.appStatus.get(entry.appId)?.deploymentStatus : undefined,
    );
    const text =
        entry.error ?? (state === "active" ? describeStatus("app", deploymentStatus).label : ENTRY_STATE_TEXT[state]);
    return (
        <DropdownMenuItem
            className="items-start gap-3 py-2"
            disabled={!entry.appId}
            onSelect={() => entry.appId && onOpenDeployment(entry.appId, entry.deploymentId)}
        >
            <span className={cn("mt-2 size-2 shrink-0 rounded-full", STATE_DOT[state])} />
            <span className="min-w-0 flex-1">
                <span className="block truncate text-heading-14" title={entry.name}>
                    {entry.name}
                </span>
                <span
                    className={cn(
                        "block truncate text-copy-13",
                        state === "failed" ? "text-danger" : "text-muted-foreground",
                    )}
                >
                    {text}
                </span>
            </span>
        </DropdownMenuItem>
    );
}

function RunIcon({ run, states }: { run: Run; states: EntryState[] }) {
    const { finished, allLive, failed } = runProgress(states);
    if (allLive) return <IconCircleCheckFilled className="size-4 text-success" aria-hidden="true" />;
    if (finished)
        return (
            <IconAlertCircleFilled
                className={cn("size-4", failed ? "text-danger" : "text-muted-foreground")}
                aria-hidden="true"
            />
        );
    return (
        <span className="flex items-center gap-1" aria-hidden="true">
            {states.map((state, index) => (
                <span
                    key={run.entries[index].appId ?? run.entries[index].name}
                    className={cn("size-1.5 rounded-full", STATE_DOT[state])}
                />
            ))}
        </span>
    );
}

/** The pill in the top bar that follows a started run to the end. */
function DeployRunStatus({
    run,
    states,
    onOpenDeployment,
    onDismiss,
    onCancel,
}: {
    run: Run;
    states: EntryState[];
    onOpenDeployment: (appId: string, deploymentId?: string) => void;
    onDismiss: () => void;
    onCancel: () => void;
}) {
    const { finished, allLive, failed, label } = runProgress(states);
    return (
        <div role="status" aria-live="polite" className="flex items-center gap-1 animate-in fade-in-0 duration-base">
            <DropdownMenu modal={false}>
                <DropdownMenuTrigger asChild>
                    <button type="button" className={cn("activity", allLive && "done", finished && failed && "failed")}>
                        <RunIcon run={run} states={states} />
                        <span className="tabular-nums">{label}</span>
                        <IconChevronDown className="size-3.5" aria-hidden="true" />
                    </button>
                </DropdownMenuTrigger>
                <DropdownMenuContent align="end" className="min-w-72">
                    {run.entries.map((entry, index) => (
                        <RunEntryItem
                            key={entry.appId ?? entry.name}
                            entry={entry}
                            state={states[index]}
                            onOpenDeployment={onOpenDeployment}
                        />
                    ))}
                </DropdownMenuContent>
            </DropdownMenu>
            {/* A run of one App is cancelled from that App's header, like any other deploy of it. */}
            {!finished && run.entries.length > 1 && cancellable(run, states).length > 0 && (
                <Button variant="ghost" size="sm" onClick={onCancel}>
                    Cancel
                </Button>
            )}
            {finished && (
                <button type="button" className="icon-btn sm" aria-label="Dismiss" onClick={onDismiss}>
                    <IconX aria-hidden="true" />
                </button>
            )}
        </div>
    );
}

/** What a row of the changes menu says: why its App can't deploy, else what changed. */
function changeText(change: PendingAppChange) {
    if (change.problem) return change.problem;
    if (change.changes.length) return change.changes.join(" · ");
    return change.isNew ? "New App" : "Changed";
}

/**
 * What isn't deployed yet, one row per App that opens it, then Review for choosing which deploy and what each change
 * was, and Discard for all of them.
 */
function ChangesMenu({
    label,
    apps,
    changes,
    onSelectApp,
    onReview,
    onDiscardAll,
}: {
    label: string;
    apps: AppExtendedModel[];
    changes: PendingAppChange[];
    onSelectApp: (appId: string) => void;
    onReview: () => void;
    onDiscardAll: () => void;
}) {
    const byId = new Map(apps.map((app) => [app.id, app]));
    const discardable = changes.filter(({ isNew }) => !isNew).length;
    const filter = useMenuFilter(changes.length);
    const shown = changes.filter((change) => filter.matches(`${change.name} ${changeText(change)}`));
    return (
        <DropdownMenu modal={false} onOpenChange={filter.onOpenChange}>
            <DropdownMenuTrigger asChild>
                <Button variant="ghost" size="sm" className="tabular-nums" aria-label={`Review ${label}`}>
                    {label}
                </Button>
            </DropdownMenuTrigger>
            <DropdownMenuContent
                align="end"
                sideOffset={8}
                className="popover w-85"
                onKeyDownCapture={filter.onKeyDownCapture}
            >
                <MenuFilterField filter={filter} placeholder="Find a change" />
                <DropdownMenuLabel>
                    Not deployed yet{filter.filtering && <span className="tabular-nums"> · {changes.length}</span>}
                </DropdownMenuLabel>
                {shown.map((change) => {
                    const app = byId.get(change.appId);
                    return (
                        <DropdownMenuItem key={change.appId} onSelect={() => onSelectApp(change.appId)}>
                            {app ? <NodeMark app={app} /> : <ProductIcon.app aria-hidden="true" />}
                            <span className="stack-2 grow">
                                <span className="truncate">{change.name}</span>
                                <span className="truncate">
                                    <span className={cn(change.problem && "danger-text")}>{changeText(change)}</span>
                                </span>
                            </span>
                        </DropdownMenuItem>
                    );
                })}
                {shown.length === 0 && <p className="menu-empty">Nothing matches “{filter.text.trim()}”</p>}
                <DropdownMenuSeparator />
                <DropdownMenuItem onSelect={onReview}>
                    <IconListCheckFilled aria-hidden="true" />
                    <span>Review changes</span>
                </DropdownMenuItem>
                {discardable > 0 && (
                    <DropdownMenuItem tone="destructive" onSelect={onDiscardAll}>
                        <IconTrashFilled aria-hidden="true" />
                        <span>Discard {discardable > 2 ? `all ${discardable} ` : ""}changes</span>
                    </DropdownMenuItem>
                )}
            </DropdownMenuContent>
        </DropdownMenu>
    );
}

/** The staged changes in the top bar: how many, which opens their menu, and the one orange Deploy. */
function PendingChangesBar({
    count,
    changeCount,
    pending,
    canDeploy,
    menu,
    onDeploy,
}: {
    count: number;
    /** Every staged change across those Apps. */
    changeCount: number;
    pending: boolean;
    canDeploy: boolean;
    menu: (label: string) => ReactNode;
    onDeploy: () => void;
}) {
    const changes = `${changeCount} ${changeCount === 1 ? "change" : "changes"}`;
    return (
        <div role="status" className="flex items-center gap-1 animate-in fade-in-0 duration-base">
            <span className="sr-only">{appCount(count)} to deploy</span>
            {menu(changes)}
            <Button
                variant="brand"
                size="sm"
                disabled={pending || !canDeploy}
                onClick={onDeploy}
                aria-keyshortcuts="Shift+Enter"
                aria-label={count > 1 ? `Deploy ${appCount(count)}` : undefined}
            >
                {pending ? <Loader /> : <ProductIcon.deployment />}
                Deploy
            </Button>
        </div>
    );
}

/** The deploy shortcut deploys the pending changes while there are any. */
function useDeployShortcut(enabled: boolean, deploy: () => void) {
    const onShortcut = useEffectEvent((event: KeyboardEvent) => {
        if (!enabled || !isDeployShortcut(event)) return;
        event.preventDefault();
        deploy();
    });
    useEffect(() => {
        const onKeyDown = (event: KeyboardEvent) => onShortcut(event);
        window.addEventListener("keydown", onKeyDown);
        return () => window.removeEventListener("keydown", onKeyDown);
    }, []);
}

/** Starts the deploys of the selected changes and answers the run that follows them, or nothing when refused. */
function useStartDeploys(project: { projectId: string; projectName: string; environmentId: string }) {
    const deployChanges = useApiMutation(appContracts.deployProjectChanges, { problems: "caller" });
    return async (selected: PendingAppChange[]): Promise<Run | undefined> => {
        const startedAt = Date.now();
        const started = await Toast.fromMutation(
            () =>
                deployChanges.mutateAsync({
                    params: { projectId: project.projectId },
                    body: { environmentId: project.environmentId, appIds: selected.map(({ appId }) => appId) },
                }),
            "Deploys started",
            "Starting deploys…",
        );
        if (!started) return undefined;
        const entries: RunEntry[] = started.map(({ appId, name, deploymentId, error }) => ({
            appId,
            name,
            deploymentId,
            error,
        }));
        announceStartedDeploys(entries, project, new Date(startedAt).toISOString());
        return { startedAt, entries };
    };
}

/**
 * The deploys a Deploy started, each entry's state, and the run's end: once every App is live, the pill shows that a
 * moment and goes.
 */
function useDeployRun() {
    const [run, setRun] = useState<Run>();
    // Each entry's state, not the statuses behind it: the bar renders again only when one of them moves on.
    const states = useAppStatus(
        useShallow(
            (state) =>
                run?.entries.map((entry) =>
                    entryState(entry, run, entry.appId ? state.appStatus.get(entry.appId) : undefined),
                ) ?? [],
        ),
    );
    const allLive = !!run && runProgress(states).allLive;
    useEffect(() => {
        if (!allLive) return;
        const timer = window.setTimeout(() => setRun(undefined), DONE_VISIBLE_MS);
        return () => window.clearTimeout(timer);
    }, [allLive]);
    return { run, setRun, states };
}

/**
 * The Environment's pending changes and the one Deploy for all of them, in the top bar. Once pressed, a pill
 * follows those deploys to the end: which Apps are live, which are still going, which failed.
 */
export default function ProjectDeployBar({
    apps,
    projectId,
    projectName,
    environmentId,
    changes,
    onOpenDeployment,
    onSelectApp,
}: {
    apps: AppExtendedModel[];
    projectId: string;
    projectName: string;
    environmentId: string;
    changes: PendingAppChange[];
    onOpenDeployment: (appId: string, deploymentId?: string) => void;
    onSelectApp: (appId: string) => void;
}) {
    const [open, setOpen] = useState(false);
    const [excluded, setExcluded] = useState<ReadonlySet<string>>(NONE_EXCLUDED);
    const [pending, setPending] = useState(false);
    const { run, setRun, states } = useDeployRun();
    const staged = useStagedChanges(projectId, environmentId);
    const selected = deployable(changes, excluded);

    useDeployShortcut(changes.length > 0, () => void deploy());

    const cancellation = useApiMutation(appContracts.cancelAppDeployment, { problems: "caller" });
    const startDeploys = useStartDeploys({ projectId, projectName, environmentId });
    const deploy = async () => {
        if (pending || !selected.length) return;
        setPending(true);
        try {
            const started = await startDeploys(selected);
            if (!started) return;
            setRun(started);
            setOpen(false);
            setExcluded(NONE_EXCLUDED);
        } finally {
            setPending(false);
        }
    };

    if (run)
        return (
            <DeployRunStatus
                run={run}
                states={states}
                onOpenDeployment={onOpenDeployment}
                onDismiss={() => setRun(undefined)}
                onCancel={() => void cancelRun(cancellation.mutateAsync, run, states)}
            />
        );

    if (!changes.length) return null;
    return (
        <>
            <PendingChangesBar
                count={changes.length}
                changeCount={changes.reduce((total, change) => total + Math.max(1, change.changes.length), 0)}
                pending={pending}
                canDeploy={!!selected.length}
                menu={(label) => (
                    <ChangesMenu
                        label={label}
                        apps={apps}
                        changes={changes}
                        onSelectApp={onSelectApp}
                        onReview={() => {
                            setOpen(true);
                            staged.load(changes.map(({ appId }) => appId));
                        }}
                        onDiscardAll={() => void staged.discardAll(changes)}
                    />
                )}
                onDeploy={() => void deploy()}
            />
            <ReviewChangesDialog
                open={open}
                onOpenChange={setOpen}
                changes={changes}
                excluded={excluded}
                setExcluded={setExcluded}
                pending={pending}
                onDeploy={() => void deploy()}
                staged={staged}
            />
        </>
    );
}

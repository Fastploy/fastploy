import {
    IconAlertCircleFilled as AlertCircle,
    IconCircleCheckFilled as CircleCheck,
    IconLoader2 as Loader,
} from "@tabler/icons-react";
import { Handle, Position } from "@xyflow/react";
import { memo, type ReactNode, useEffect, useRef, useState } from "react";
import type { PendingAppChange } from "@/shared/contracts/app/projects";
import { formatClock } from "@/shared/format/date";
import type { AppExtendedModel } from "@/shared/model/app-extended.model";
import { describeStatus, isDeleting } from "@/shared/status/registry";
import { isConfiguredSource } from "@/shared/utils/git-source.utils";
import { AppNodeLogo } from "@/web/components/custom/app-node-logo";
import AppStatusIndicator from "@/web/components/custom/app-status-indicator";
import { DeletingIcon } from "@/web/components/custom/deleting-icon";
import { RelativeTime } from "@/web/components/custom/relative-time";
import { StatusBadge } from "@/web/components/ui/status-badge";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/web/components/ui/tooltip";
import { useElapsedSeconds } from "@/web/lib/hooks/use-elapsed-seconds";
import { useAppStatus } from "@/web/lib/states/zustand.states";
import { confirmingNote, statusSince } from "@/web/lib/utils/app-replicas.utils";
import { appKindLabel } from "@/web/lib/utils/app-source.utils";
import { cn } from "@/web/lib/utils/utils";
import { deletingLabel } from "./app-deletion.utils";

function NodeHint({ label, children }: { label: ReactNode; children: ReactNode }) {
    return (
        <Tooltip>
            <TooltipTrigger asChild>{children}</TooltipTrigger>
            <TooltipContent>{label}</TooltipContent>
        </Tooltip>
    );
}

export interface AppNodeData extends Record<string, unknown> {
    app: AppExtendedModel;
    change?: PendingAppChange;
    onOpenDeployment: (appId: string, deploymentId?: string) => void;
}

const ACTIVE_STATUSES = new Set(["BUILDING", "DEPLOYING", "PENDING"]);
const LIVE_FLASH_MS = 4000;

const isActive = (status?: string) => !!status && ACTIVE_STATUSES.has(status);

/**
 * What a card says about the App's latest deploy: in progress with its clock, just gone live, or
 * failed. Undefined when there's nothing to say beyond the ordinary status.
 */
function useCardDeployment(appId: string) {
    // Fields, not the status object: replica counts and resource versions change it far more often.
    const status = useAppStatus((state) => state.appStatus.get(appId)?.deploymentStatus);
    const deploymentId = useAppStatus((state) => state.appStatus.get(appId)?.deploymentId);
    const startedAt = useAppStatus((state) => state.appStatus.get(appId)?.deploymentStartedAt);
    const errorMessage = useAppStatus((state) => state.appStatus.get(appId)?.errorMessage);
    const confirming = useAppStatus((state) => state.appStatus.get(appId)?.confirming);
    // A failed deploy leaves the previous version running when Replicas still answer.
    const previousRuns = useAppStatus((state) => (state.appStatus.get(appId)?.readyReplicas ?? 0) > 0);
    const active = isActive(status);
    const elapsed = useElapsedSeconds(startedAt, active);
    const previous = useRef(status);
    const [justLive, setJustLive] = useState(false);
    useEffect(() => {
        const was = previous.current;
        previous.current = status;
        if (!isActive(was) || status !== "DEPLOYED") return;
        setJustLive(true);
        const timer = window.setTimeout(() => setJustLive(false), LIVE_FLASH_MS);
        return () => window.clearTimeout(timer);
    }, [status]);
    let phase: "active" | "failed" | "live" | undefined;
    if (active) phase = "active";
    else if (status === "ERROR") phase = "failed";
    else if (justLive) phase = "live";
    const reason = phase === "failed" ? errorMessage : undefined;
    const note = status && confirmingNote({ deploymentStatus: status, confirming });
    return { phase, status, elapsed, deploymentId, previousRuns, reason, note } as const;
}

type CardDeployment = ReturnType<typeof useCardDeployment>;

function CardDeployState({ deployment, onOpen }: { deployment: CardDeployment; onOpen: () => void }) {
    const open = (event: React.MouseEvent) => {
        event.stopPropagation();
        onOpen();
    };
    if (deployment.phase === "active") {
        // Its Replicas all ready while it still reads Deploying: the Overview's explanation, on hover and to screen readers.
        const button = (
            <button
                type="button"
                onClick={open}
                className="nodrag flex shrink-0 items-center gap-2 whitespace-nowrap rounded-sm text-label-13 text-info outline-none hover:underline focus-visible:focus-ring"
            >
                <Loader className="size-3.5 animate-spin" aria-hidden="true" />
                {describeStatus("app", deployment.status).label}
                {deployment.elapsed !== undefined && (
                    <span className="tabular-nums text-info/80">· {formatClock(deployment.elapsed)}</span>
                )}
                {deployment.note && <span className="sr-only">. {deployment.note}</span>}
            </button>
        );
        return deployment.note ? <NodeHint label={deployment.note}>{button}</NodeHint> : button;
    }
    if (deployment.phase === "failed" && deployment.previousRuns)
        return (
            <span className="flex min-w-0 flex-col gap-2">
                <span className="flex items-center gap-2 whitespace-nowrap text-label-13 text-muted-foreground">
                    <span aria-hidden="true" className="size-2 shrink-0 rounded-full bg-success" />
                    Previous version runs
                </span>
                <button
                    type="button"
                    onClick={open}
                    className="nodrag flex w-fit items-center gap-1 whitespace-nowrap rounded-chip bg-danger/12 px-2 py-1 text-label-12 text-danger outline-none hover:underline focus-visible:focus-ring"
                >
                    <AlertCircle className="size-3 shrink-0" aria-hidden="true" /> New deploy failed
                </button>
            </span>
        );
    if (deployment.phase === "failed")
        return (
            <button
                type="button"
                onClick={open}
                className="nodrag flex shrink-0 items-center gap-2 whitespace-nowrap rounded-sm text-label-13 text-danger outline-none hover:underline focus-visible:focus-ring"
            >
                <AlertCircle className="size-4" aria-hidden="true" /> Failed · View logs
            </button>
        );
    return (
        <span className="flex shrink-0 items-center gap-2 whitespace-nowrap text-label-13 text-success animate-in fade-in-0 duration-base">
            <CircleCheck className="size-4" aria-hidden="true" /> Running
        </span>
    );
}

/** The line under the App's name: its public domain, else what kind of App it is. */
function appSubtitle(app: AppExtendedModel) {
    const domain = app.domains[0]?.hostname;
    if (domain) return domain;
    const kind = appKindLabel(app);
    if (kind !== app.name) return kind;
    return app.appType === "APP" ? "App" : "Database";
}

function StagedBadge({ change }: { change: PendingAppChange }) {
    const count = change.changes.length;
    return (
        <NodeHint label={change.changes.join(" · ")}>
            <StatusBadge tone="success">
                {change.isNew ? "New" : `${count} ${count === 1 ? "change" : "changes"}`}
            </StatusBadge>
        </NodeHint>
    );
}

function AppNodeHeader({ app, change }: { app: AppExtendedModel; change?: PendingAppChange }) {
    return (
        <div className="flex items-start gap-2">
            <AppNodeLogo app={app} label={app.name} className="size-8 rounded-md" />
            <div className="min-w-0 flex-1">
                {/* Enter on the focused name opens the App like a click does; the click bubbles to the node. */}
                <button
                    type="button"
                    className="block max-w-full truncate rounded-sm text-heading-14 outline-none focus-visible:focus-ring"
                    title={app.name}
                >
                    {app.name}
                </button>
                <p
                    className={cn(
                        "truncate text-copy-13 text-muted-foreground",
                        app.domains[0]?.hostname && "font-mono text-label-12",
                    )}
                >
                    {appSubtitle(app)}
                </p>
            </div>
            {change && <StagedBadge change={change} />}
        </div>
    );
}

function DeletionState({ app }: { app: AppExtendedModel }) {
    if (isDeleting(app))
        return (
            <span className="flex shrink-0 items-center gap-2 whitespace-nowrap text-label-13 text-muted-foreground">
                <DeletingIcon moving className="size-4" /> {deletingLabel(app)}
            </span>
        );
    return (
        <span className="flex shrink-0 items-center gap-2 whitespace-nowrap text-label-13 text-danger">
            <AlertCircle className="size-4" aria-hidden="true" /> Deletion failed
        </span>
    );
}

function NewAppState({ app }: { app: AppExtendedModel }) {
    if (isConfiguredSource(app))
        return (
            <span className="flex shrink-0 items-center gap-2 whitespace-nowrap text-label-13 text-success">
                <CircleCheck className="size-4" aria-hidden="true" /> Ready to deploy
            </span>
        );
    return (
        <span className="flex shrink-0 items-center gap-2 whitespace-nowrap text-label-13 text-warning">
            <AlertCircle className="size-4" aria-hidden="true" /> Choose a source
        </span>
    );
}

/** The card's status line: deletion first, then a deploy in flight, then a new App's readiness. */
function AppNodeState({
    app,
    isNew,
    deployment,
    onOpenDeployment,
}: {
    app: AppExtendedModel;
    isNew: boolean;
    deployment: CardDeployment;
    onOpenDeployment: AppNodeData["onOpenDeployment"];
}) {
    if (app.deletionStatus) return <DeletionState app={app} />;
    if (deployment.phase)
        return (
            <CardDeployState deployment={deployment} onOpen={() => onOpenDeployment(app.id, deployment.deploymentId)} />
        );
    // A new App has no Deployment yet, so it has no live status either.
    if (isNew && (!deployment.status || deployment.status === "SHUTDOWN")) return <NewAppState app={app} />;
    return (
        <span className="shrink-0 whitespace-nowrap">
            <AppStatusIndicator appId={app.id} showLabel />
        </span>
    );
}

/** When the App last deployed, or was stopped, from its live status; the full time is the tooltip. */
function LastDeploy({ appId }: { appId: string }) {
    const deploymentStartedAt = useAppStatus((state) => state.appStatus.get(appId)?.deploymentStartedAt);
    const stoppedAt = useAppStatus((state) => state.appStatus.get(appId)?.stoppedAt);
    const deploymentStatus = useAppStatus((state) => state.appStatus.get(appId)?.deploymentStatus);
    const at = deploymentStatus && statusSince({ deploymentStatus, deploymentStartedAt, stoppedAt });
    if (!at) return null;
    return <RelativeTime at={at} className="ml-auto shrink-0 truncate text-label-12 tabular-nums text-tertiary" />;
}

function cardClassName({
    staged,
    phase,
    deleting,
    selected,
}: {
    staged: boolean;
    phase: CardDeployment["phase"];
    deleting: boolean;
    selected?: boolean;
}) {
    let interaction = "hover:border-stroke-strong hover:shadow-lg";
    if (selected) interaction = "border-foreground/45 shadow-ring-node";
    else if (staged) interaction = "hover:border-success/55";
    return cn(
        "relative w-[240px] cursor-grab overflow-hidden rounded-lg border text-left shadow-sm transition-[border-color,box-shadow] duration-base active:cursor-grabbing",
        staged ? "border-success/30 bg-staged" : "bg-card",
        phase === "active" && "border-info/40",
        phase === "failed" && "border-danger/45",
        deleting && "opacity-60",
        interaction,
    );
}

/** One App on the canvas: its name, where it answers (else what it is), its status and when it last deployed. Ports, traffic rules, health checks and Volumes live in the App's settings, never on the card. */
export const AppNode = memo(function AppNode({ data, selected }: { data: AppNodeData; selected?: boolean }) {
    const { app, change, onOpenDeployment } = data;
    const deployment = useCardDeployment(app.id);
    // Why the deletion or the deploy failed, in one line; later lines hold what the Compute said.
    const reason = (app.deletionStatus === "FAILED" ? app.deletionError : deployment.reason)?.split("\n")[0];

    return (
        <div
            className={cardClassName({
                staged: !!change,
                phase: deployment.phase,
                deleting: isDeleting(app),
                selected,
            })}
        >
            <Handle type="target" position={Position.Left} className="!invisible" />
            <div className="p-3">
                <AppNodeHeader app={app} change={change} />
                <div className="mt-3 flex min-h-5 items-center gap-2">
                    <AppNodeState
                        app={app}
                        isNew={!!change?.isNew}
                        deployment={deployment}
                        onOpenDeployment={onOpenDeployment}
                    />
                    {!app.deletionStatus && deployment.phase !== "active" && <LastDeploy appId={app.id} />}
                </div>
                {/* One line; View logs has the rest of a deploy's. */}
                {reason && (
                    <p className="mt-2 truncate text-copy-13 text-danger" title={reason}>
                        {reason}
                    </p>
                )}
            </div>
            {deployment.phase === "active" && (
                <div className="absolute inset-x-0 bottom-0 h-0.5 overflow-hidden" aria-hidden="true">
                    <div className="h-full w-1/3 animate-[canvas-progress_1.4s_ease-in-out_infinite] bg-info" />
                </div>
            )}
            <Handle type="source" position={Position.Right} className="!invisible" />
        </div>
    );
});

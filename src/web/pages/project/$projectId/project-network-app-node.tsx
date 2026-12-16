import { IconBrandGithubFilled, IconGitBranch, IconLockFilled, IconX } from "@tabler/icons-react";
import { Handle, Position } from "@xyflow/react";
import { memo, type ReactNode, useEffect, useRef, useState } from "react";
import type { PendingAppChange } from "@/shared/contracts/app/projects";
import { formatClock } from "@/shared/format/date";
import type { AppExtendedModel } from "@/shared/model/app-extended.model";
import { describeStatus, isDeleting } from "@/shared/status/registry";
import { isConfiguredSource } from "@/shared/utils/git-source.utils";
import { DeletingIcon } from "@/web/components/custom/deleting-icon";
import { ProductIcon } from "@/web/components/custom/product-icons";
import { RelativeTime } from "@/web/components/custom/relative-time";
import { Loader } from "@/web/components/ui/loader";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/web/components/ui/tooltip";
import { useElapsedSeconds } from "@/web/lib/hooks/use-elapsed-seconds";
import { useAppStatus } from "@/web/lib/states/zustand.states";
import { confirmingNote, statusSince } from "@/web/lib/utils/app-replicas.utils";
import { type AppState, appState } from "@/web/lib/utils/app-state.utils";
import { cn } from "@/web/lib/utils/utils";
import { deletingLabel } from "./app-deletion.utils";
import { appSource, domainNames, nodeKind, volumeLabel } from "./canvas-node.utils";
import { NodeMark } from "./node-mark";

function NodeHint({ label, sub, children }: { label: ReactNode; sub?: ReactNode; children: ReactNode }) {
    return (
        <Tooltip>
            <TooltipTrigger asChild>{children}</TooltipTrigger>
            <TooltipContent>
                {label}
                {sub && <span className="tip-sub">{sub}</span>}
            </TooltipContent>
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
/** A card lists this many domains, then "+N more" names the rest on hover. */
const CARD_DOMAINS = 2;

const isActive = (status?: string) => !!status && ACTIVE_STATUSES.has(status);

/**
 * What a card says about the App's latest deploy: in progress with its clock, just gone live, or failed. Undefined
 * when there's nothing to say beyond the ordinary status.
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
    const reason = phase === "failed" ? errorMessage?.split("\n")[0] : undefined;
    const note = status && confirmingNote({ deploymentStatus: status, confirming });
    return { phase, status, elapsed, deploymentId, previousRuns, reason, note } as const;
}

type CardDeployment = ReturnType<typeof useCardDeployment>;

/** The design's status word: a dot and the state, in the state's colour. */
function StatusWord({
    tone,
    className,
    children,
}: {
    tone?: "ok" | "warn" | "danger" | "off";
    className?: string;
    children: ReactNode;
}) {
    const text = tone && tone !== "off" ? `${tone}-text` : undefined;
    return (
        <span className={cn("status", text, className)}>
            <span className={cn("dot", tone)} aria-hidden="true" />
            {children}
        </span>
    );
}

const TONE: Record<AppState, "ok" | "warn" | "danger" | "off"> = {
    running: "ok",
    busy: "warn",
    failed: "danger",
    stopped: "off",
    unknown: "off",
    checking: "off",
};

/** An App's settled state from its live status: Running, Stopped, Failed and the rest, with Replica counts. */
function LiveState({ appId }: { appId: string }) {
    const status = useAppStatus((state) => state.appStatus.get(appId)?.deploymentStatus);
    const isLoading = useAppStatus((state) => state.isLoading);
    const hasDeployment = useAppStatus((state) => state.appStatus.get(appId)?.hasDeployment);
    if (status === "SHUTDOWN" && !hasDeployment) return <StatusWord tone="off">Not deployed</StatusWord>;
    if (!status) return <StatusWord tone="off">{isLoading ? "Checking…" : "Unknown"}</StatusWord>;
    return <StatusWord tone={TONE[appState(status)]}>{describeStatus("app", status).label}</StatusWord>;
}

/** A rollout's progress once it is rolling out: how many of the Replicas it asks for are ready. */
function useRolloutProgress(appId: string, status: string | undefined) {
    const replicas = useAppStatus((state) => state.appStatus.get(appId)?.replicas ?? 0);
    const ready = useAppStatus((state) => state.appStatus.get(appId)?.readyReplicas ?? 0);
    return status === "DEPLOYING" && replicas > 1 && ready < replicas ? ` · ${ready} of ${replicas} Replicas` : "";
}

function DeployingState({
    appId,
    deployment,
    onOpen,
}: {
    appId: string;
    deployment: CardDeployment;
    onOpen: () => void;
}) {
    const progress = useRolloutProgress(appId, deployment.status);
    // Its Replicas all ready while it still reads Deploying: the Overview's explanation, on hover and to screen readers.
    const button = (
        <button type="button" onClick={onOpen} className="nodrag status warn-text">
            <Loader />
            {describeStatus("app", deployment.status).label}
            {progress}
            {deployment.note && <span className="sr-only">. {deployment.note}</span>}
        </button>
    );
    return deployment.note ? <NodeHint label={deployment.note}>{button}</NodeHint> : button;
}

/** The foot's state: deletion first, then a deploy in flight or just failed, then a new App's readiness. */
function FootState({
    app,
    isNew,
    deployment,
    onOpen,
}: {
    app: AppExtendedModel;
    isNew: boolean;
    deployment: CardDeployment;
    onOpen: () => void;
}) {
    if (app.deletionStatus === "FAILED")
        return (
            <span className="status danger-text">
                <IconX aria-hidden="true" /> Deletion failed
            </span>
        );
    if (isDeleting(app))
        return (
            <span className="status">
                <DeletingIcon moving /> {deletingLabel(app)}
            </span>
        );
    if (deployment.phase === "active") return <DeployingState appId={app.id} deployment={deployment} onOpen={onOpen} />;
    if (deployment.phase === "failed" && deployment.previousRuns) return <StatusWord tone="ok">Running</StatusWord>;
    if (deployment.phase === "failed")
        return (
            <button type="button" onClick={onOpen} className="nodrag status danger-text">
                <IconX aria-hidden="true" /> Failed · View logs
            </button>
        );
    if (deployment.phase === "live")
        return (
            <StatusWord tone="ok" className="animate-in fade-in-0 duration-base">
                Running
            </StatusWord>
        );
    // A new App has no Deployment yet, so it has no live status either.
    if (isNew && (!deployment.status || deployment.status === "SHUTDOWN"))
        return isConfiguredSource(app) ? (
            <StatusWord tone="ok">Ready to deploy</StatusWord>
        ) : (
            <StatusWord tone="warn">Choose a source</StatusWord>
        );
    return <LiveState appId={app.id} />;
}

/** Ready Replicas beside the state, once more than one serves. */
function ReplicaChip({ appId }: { appId: string }) {
    const ready = useAppStatus((state) => state.appStatus.get(appId)?.readyReplicas ?? 0);
    if (ready < 2) return null;
    return (
        <NodeHint label={`${ready} Replicas ready`}>
            <span className="chip chip-sq tabular-nums">{ready}×</span>
        </NodeHint>
    );
}

/** When the App last deployed, or was stopped, from its live status; the full time is the tooltip. */
function LastDeploy({ appId }: { appId: string }) {
    const deploymentStartedAt = useAppStatus((state) => state.appStatus.get(appId)?.deploymentStartedAt);
    const stoppedAt = useAppStatus((state) => state.appStatus.get(appId)?.stoppedAt);
    const deploymentStatus = useAppStatus((state) => state.appStatus.get(appId)?.deploymentStatus);
    const at = deploymentStatus && statusSince({ deploymentStatus, deploymentStartedAt, stoppedAt });
    if (!at) return null;
    return <RelativeTime at={at} short className="end" />;
}

/** The card's end: a deploy's clock while it runs, else when it last deployed; a database names its version. */
function FootEnd({ app, deployment }: { app: AppExtendedModel; deployment: CardDeployment }) {
    if (app.deletionStatus) return null;
    if (deployment.phase === "active")
        return deployment.elapsed === undefined ? null : (
            <span className="end warn-text">{formatClock(deployment.elapsed)}</span>
        );
    return <LastDeploy appId={app.id} />;
}

/** Where the App answers and where it comes from: its domains or Private, and its repository or image. */
function NodeField({ app }: { app: AppExtendedModel }) {
    const domains = domainNames(app);
    const source = appSource(app);
    const shown = domains.slice(0, CARD_DOMAINS);
    const rest = domains.slice(CARD_DOMAINS);
    return (
        <div className="node-field">
            {shown.length ? (
                shown.map((domain, index) => (
                    <div key={domain} className="nf-line">
                        <ProductIcon.domain aria-hidden="true" />
                        <span title={domain}>{domain}</span>
                        {index === CARD_DOMAINS - 1 && rest.length > 0 && (
                            <NodeHint label={`${rest.length} more domains`} sub={rest.join(", ")}>
                                <b className="nf-more">+{rest.length} more</b>
                            </NodeHint>
                        )}
                    </div>
                ))
            ) : (
                <div className="nf-line muted">
                    <IconLockFilled aria-hidden="true" />
                    <span>Private</span>
                </div>
            )}
            <div className={cn("nf-line muted", source.mono && "mono")}>
                <SourceIcon kind={source.kind} />
                <span title={source.title}>{source.text}</span>
            </div>
        </div>
    );
}

function SourceIcon({ kind }: { kind: ReturnType<typeof appSource>["kind"] }) {
    if (kind === "github") return <IconBrandGithubFilled aria-hidden="true" />;
    if (kind === "git") return <IconGitBranch aria-hidden="true" />;
    if (kind === "database") return <ProductIcon.database aria-hidden="true" />;
    return <ProductIcon.containerImage aria-hidden="true" />;
}

/** Not deployed yet: Changed, or New for an App never deployed, with what changed on hover. */
function ChangedChip({ change }: { change: PendingAppChange }) {
    return (
        <NodeHint label="Not deployed yet" sub={change.changes.join(" · ")}>
            <span className="changed">{change.isNew ? "New" : "Changed"}</span>
        </NodeHint>
    );
}

/** A failed deploy in one quiet line: Last deploy failed while the previous version serves, else why it failed. */
function DeployAlert({ deployment, onOpen }: { deployment: CardDeployment; onOpen: () => void }) {
    if (deployment.phase !== "failed" || (!deployment.previousRuns && !deployment.reason)) return null;
    const text = deployment.previousRuns ? "Last deploy failed" : (deployment.reason as string);
    const alert = (
        <button type="button" onClick={onOpen} className="nodrag node-alert" title={deployment.reason}>
            <IconX aria-hidden="true" />
            <span>{text}</span>
        </button>
    );
    return deployment.previousRuns ? (
        <NodeHint label="Last deploy failed" sub="Still serving the previous Deployment">
            {alert}
        </NodeHint>
    ) : (
        alert
    );
}

function nodeClass(app: AppExtendedModel, deployment: CardDeployment, stopped: boolean) {
    if (isDeleting(app)) return "deleting";
    if (deployment.phase === "active") return "deploying";
    if (deployment.phase === "failed") return deployment.previousRuns ? "attn" : "failed";
    return stopped ? "stopped" : undefined;
}

/**
 * One App on the canvas, as the design draws it: its mark, name and kind above the card; the card with where it
 * answers and where it comes from, and its state, Replicas and last deploy; a database's Volumes hang under it.
 * Ports, traffic rules and health checks live in the App's settings, never on the card.
 */
export const AppNode = memo(function AppNode({ data }: { data: AppNodeData; selected?: boolean }) {
    const { app, change, onOpenDeployment } = data;
    const deployment = useCardDeployment(app.id);
    const open = () => onOpenDeployment(app.id, deployment.deploymentId);
    const kind = nodeKind(app);
    // Stopped by someone, not just never deployed: a new App's card stays as bright as any other.
    const stopped = useAppStatus((state) => {
        const live = state.appStatus.get(app.id);
        return live?.deploymentStatus === "SHUTDOWN" && live.hasDeployment;
    });

    return (
        <div className={cn("node", nodeClass(app, deployment, stopped))}>
            <div className="node-label">
                <NodeMark app={app} />
                {/* Enter on the focused name opens the App like a click does; the click bubbles to the node. */}
                <button type="button" className="name" title={app.name}>
                    {app.name}
                </button>
                {kind && <span className="kind">{kind}</span>}
            </div>
            <div className="node-card">
                <Handle type="target" position={Position.Left} className="!invisible" />
                {change && <ChangedChip change={change} />}
                <NodeField app={app} />
                {app.deletionStatus === "FAILED" && app.deletionError ? (
                    <p className="node-alert" title={app.deletionError}>
                        <IconX aria-hidden="true" />
                        <span>{app.deletionError.split("\n")[0]}</span>
                    </p>
                ) : (
                    !app.deletionStatus && <DeployAlert deployment={deployment} onOpen={open} />
                )}
                <div className="node-foot">
                    <FootState app={app} isNew={!!change?.isNew} deployment={deployment} onOpen={open} />
                    {!app.deletionStatus && deployment.phase !== "active" && <ReplicaChip appId={app.id} />}
                    <FootEnd app={app} deployment={deployment} />
                </div>
                <Handle type="source" position={Position.Right} className="!invisible" />
            </div>
            {app.appType !== "APP" &&
                app.appVolumes.map((volume) => (
                    <NodeHint key={volume.id} label={`Volume mounted at ${volume.containerMountPath}`}>
                        <div className="attached">
                            <ProductIcon.volume aria-hidden="true" />
                            <span>{volumeLabel(volume)}</span>
                            <span className="end">{volume.size} GB</span>
                        </div>
                    </NodeHint>
                ))}
        </div>
    );
});

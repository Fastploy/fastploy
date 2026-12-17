import {
    IconCheck,
    IconPlayerPlayFilled,
    IconPlayerStopFilled,
    IconStack2Filled,
    IconTrashFilled,
    IconX,
} from "@tabler/icons-react";
import type { PendingAppChange, ProjectStackSummary } from "@/shared/contracts/app/projects";
import type { AppExtendedModel } from "@/shared/model/app-extended.model";
import { isDeleting } from "@/shared/status/registry";
import { stackPath } from "@/shared/utils/dashboard-paths.utils";
import AppStatusIndicator from "@/web/components/custom/app-status-indicator";
import { DeletingIcon } from "@/web/components/custom/deleting-icon";
import { ProductIcon } from "@/web/components/custom/product-icons";
import { Button } from "@/web/components/ui/button";
import { Link } from "@/web/components/ui/link";
import { StatusBadge } from "@/web/components/ui/status-badge";
import { useAppStatus } from "@/web/lib/states/zustand.states";
import { isServing, liveAppState } from "@/web/lib/utils/app-state.utils";
import { deletingLabel } from "./app-deletion.utils";
import { appSource, domainNames } from "./canvas-node.utils";
import { NodeMark } from "./node-mark";
import type { AppSelectMode } from "./use-bulk-app-actions";

/** A Stack's state: what it is doing, else how its last deploy or draft went. */
const stackStatus = (stack: ProjectStackSummary) =>
    stack.lifecycleStatus === "IDLE"
        ? (stack.deployments[0]?.status ?? stack.drafts[0]?.status ?? "DRAFT")
        : stack.lifecycleStatus;

/** What a card's foot ends with: ready Replicas for an App once more than one serves, a database's Volume size. */
function CardEnd({ app }: { app: AppExtendedModel }) {
    const ready = useAppStatus((state) => state.appStatus.get(app.id)?.readyReplicas ?? 0);
    const deploying = useAppStatus((state) => state.appStatus.get(app.id)?.deploymentStatus === "DEPLOYING");
    if (app.deletionStatus) return null;
    if (app.appType !== "APP") {
        const size = app.appVolumes.reduce((sum, { size }) => sum + size, 0);
        return size ? <span className="tabular-nums">{size} GB</span> : null;
    }
    // As the canvas's chip: a rollout says its own progress, and one Replica is no news.
    if (deploying || ready < 2) return null;
    return <span className="tabular-nums">{ready} Replicas</span>;
}

/** The card's state: its deletion while one runs or failed, else its live state. */
function CardState({ app, isNew }: { app: AppExtendedModel; isNew: boolean }) {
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
    return <AppStatusIndicator appId={app.id} showLabel neverDeployed={isNew} appearance="word" />;
}

/** One quiet red line under the card's field: why its deletion failed, or that its last deploy failed while it serves. */
function CardAlert({ app }: { app: AppExtendedModel }) {
    const lastDeployFailed = useAppStatus((state) => {
        const live = state.appStatus.get(app.id);
        return liveAppState(live?.deploymentStatus, isServing(live)).lastDeployFailed;
    });
    const text =
        app.deletionStatus === "FAILED"
            ? app.deletionError?.split("\n")[0]
            : !app.deletionStatus && lastDeployFailed && "Last deploy failed";
    if (!text) return null;
    return (
        <span
            className="node-alert"
            title={app.deletionStatus === "FAILED" ? (app.deletionError ?? undefined) : undefined}
        >
            <IconX aria-hidden="true" />
            <span>{text}</span>
        </span>
    );
}

function AppCard({
    app,
    change,
    select,
    onSelectApp,
}: {
    app: AppExtendedModel;
    change: PendingAppChange | undefined;
    select: AppSelectMode | undefined;
    onSelectApp: (appId: string) => void;
}) {
    const picking = select?.active === true;
    const picked = picking && select.isPicked(app.id);
    const body = (
        <>
            <span className="ml-top">
                <span className={picked ? "mark sm picked" : "mark sm"} aria-hidden="true">
                    {picked ? <IconCheck /> : <NodeMark app={app} />}
                </span>
                <b>{app.name}</b>
                {change && <span className="chip chip-warn">{change.isNew ? "New" : "Changed"}</span>}
            </span>
            <span className="ml-sub">{domainNames(app)[0] ?? appSource(app).text}</span>
            <CardAlert app={app} />
            <span className="ml-foot">
                <CardState app={app} isNew={!!change?.isNew} />
                <CardEnd app={app} />
            </span>
        </>
    );
    if (picking)
        return (
            <button
                type="button"
                className="ml-card"
                aria-pressed={picked}
                disabled={!select.canPick(app)}
                onClick={() => select.toggle(app.id)}
            >
                {body}
            </button>
        );
    // A deleting App has no panel to open: what it was is on its way out.
    if (isDeleting(app)) return <div className="ml-card deleting">{body}</div>;
    return (
        <button type="button" className="ml-card" onClick={() => onSelectApp(app.id)}>
            {body}
        </button>
    );
}

/**
 * The phone's canvas: one card per App, with its mark, name and whether it changed, where it answers or what it runs,
 * and its state. A tap opens the App's panel, or in select mode picks it. fastploy.yaml Stacks lead, each a way to its
 * Stack.
 */
export function MobileAppList({
    apps,
    stacks,
    pendingChanges,
    projectId,
    environmentId,
    select,
    onSelectApp,
}: {
    apps: AppExtendedModel[];
    stacks: ProjectStackSummary[];
    pendingChanges: PendingAppChange[];
    projectId: string;
    environmentId: string;
    select?: AppSelectMode;
    onSelectApp: (appId: string) => void;
}) {
    const changed = new Map(pendingChanges.map((change) => [change.appId, change]));
    const files = stacks.filter((stack) => stack.configurationMode !== "IMPORTED");
    const shown = select?.visible ?? apps;
    return (
        <div className="mobile-list">
            {!select?.active &&
                files.map((stack) => (
                    <Link
                        key={stack.id}
                        href={stackPath({ projectId, environmentId, stackId: stack.id })}
                        className="ml-card"
                    >
                        <span className="ml-top">
                            <span className="mark sm" aria-hidden="true">
                                <IconStack2Filled />
                            </span>
                            <b>{stack.name}</b>
                        </span>
                        <span className="ml-sub">fastploy.yaml</span>
                        <span className="ml-foot">
                            <StatusBadge object="stack" status={stackStatus(stack)} />
                            <span className="tabular-nums">
                                {stack.members.length} {stack.members.length === 1 ? "App" : "Apps"}
                            </span>
                        </span>
                    </Link>
                ))}
            {shown.length === 0 && <p className="ml-group">No Apps in this Environment yet.</p>}
            {shown.map((app) => (
                <AppCard
                    key={app.id}
                    app={app}
                    change={changed.get(app.id)}
                    select={select}
                    onSelectApp={onSelectApp}
                />
            ))}
        </div>
    );
}

/** Select mode's bar at the bottom of the phone, where New floats otherwise: the pick's count and what to do with it. */
export function SelectionDock({ select }: { select: AppSelectMode }) {
    const { selected, pending } = select;
    const none = selected.length === 0 || pending;
    return (
        <div className="hud hud-dock select-dock" role="toolbar" aria-label="Selected Apps">
            <span className="select-count tabular-nums">{selected.length} selected</span>
            <Button size="sm" variant="ghost" disabled={none} onClick={() => void select.start(selected)}>
                <IconPlayerPlayFilled className="text-ok-text" aria-hidden="true" /> Start
            </Button>
            <Button size="sm" variant="ghost" disabled={none} onClick={() => void select.stop(selected)}>
                <IconPlayerStopFilled className="text-danger-text" aria-hidden="true" /> Stop
            </Button>
            <Button
                size="sm"
                variant="ghost"
                className="text-danger-text"
                disabled={none}
                onClick={() => void select.remove(selected)}
            >
                <IconTrashFilled aria-hidden="true" /> Delete
            </Button>
            <Button size="sm" variant="outline" disabled={none} onClick={() => void select.deploy(selected)}>
                <ProductIcon.deployment aria-hidden="true" /> Deploy
            </Button>
            <button
                type="button"
                className="icon-btn"
                aria-label="Clear selection"
                disabled={pending}
                onClick={select.end}
            >
                <IconX aria-hidden="true" />
            </button>
        </div>
    );
}

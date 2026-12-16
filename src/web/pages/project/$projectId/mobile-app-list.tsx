import { IconStack2Filled } from "@tabler/icons-react";
import type { PendingAppChange, ProjectStackSummary } from "@/shared/contracts/app/projects";
import type { AppExtendedModel } from "@/shared/model/app-extended.model";
import { stackPath } from "@/shared/utils/dashboard-paths.utils";
import AppStatusIndicator from "@/web/components/custom/app-status-indicator";
import { Link } from "@/web/components/ui/link";
import { StatusBadge } from "@/web/components/ui/status-badge";
import { useAppStatus } from "@/web/lib/states/zustand.states";
import { appSource, domainNames } from "./canvas-node.utils";
import { NodeMark } from "./node-mark";

/** A Stack's state: what it is doing, else how its last deploy or draft went. */
const stackStatus = (stack: ProjectStackSummary) =>
    stack.lifecycleStatus === "IDLE"
        ? (stack.deployments[0]?.status ?? stack.drafts[0]?.status ?? "DRAFT")
        : stack.lifecycleStatus;

/** What a card's foot ends with: ready Replicas for an App, a database's Volume size. */
function CardEnd({ app }: { app: AppExtendedModel }) {
    const ready = useAppStatus((state) => state.appStatus.get(app.id)?.readyReplicas ?? 0);
    if (app.appType !== "APP") {
        const size = app.appVolumes.reduce((sum, { size }) => sum + size, 0);
        return size ? <span className="tabular-nums">{size} GB</span> : null;
    }
    if (!ready) return null;
    return (
        <span className="tabular-nums">
            {ready} {ready === 1 ? "Replica" : "Replicas"}
        </span>
    );
}

/**
 * The phone's canvas: one card per App, with its mark, name and whether it changed, where it answers or what it runs,
 * and its state. A tap opens the App's panel. fastploy.yaml Stacks lead, each a way to its Stack.
 */
export function MobileAppList({
    apps,
    stacks,
    pendingChanges,
    projectId,
    environmentId,
    onSelectApp,
}: {
    apps: AppExtendedModel[];
    stacks: ProjectStackSummary[];
    pendingChanges: PendingAppChange[];
    projectId: string;
    environmentId: string;
    onSelectApp: (appId: string) => void;
}) {
    const changed = new Map(pendingChanges.map((change) => [change.appId, change]));
    const files = stacks.filter((stack) => stack.configurationMode !== "IMPORTED");
    return (
        <div className="mobile-list">
            {files.map((stack) => (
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
            {apps.length === 0 && <p className="ml-group">No Apps in this Environment yet.</p>}
            {apps.map((app) => {
                const change = changed.get(app.id);
                const where = domainNames(app)[0] ?? appSource(app).text;
                return (
                    <button key={app.id} type="button" className="ml-card" onClick={() => onSelectApp(app.id)}>
                        <span className="ml-top">
                            <span className="mark sm" aria-hidden="true">
                                <NodeMark app={app} />
                            </span>
                            <b>{app.name}</b>
                            {change && <span className="chip chip-warn">{change.isNew ? "New" : "Changed"}</span>}
                        </span>
                        <span className="ml-sub">{where}</span>
                        <span className="ml-foot">
                            <AppStatusIndicator
                                appId={app.id}
                                showLabel
                                neverDeployed={change?.isNew}
                                appearance="word"
                            />
                            <CardEnd app={app} />
                        </span>
                    </button>
                );
            })}
        </div>
    );
}

import { IconCircleCheckFilled as Done, IconCircleXFilled as Failed } from "@tabler/icons-react";
import { useNavigate } from "@tanstack/react-router";
import { useEffect, useRef, useState } from "react";
import { toast } from "sonner";
import { formatClock } from "@/shared/format/date";
import type { DeploymentActivityModel } from "@/shared/model/deployment-activity.model";
import type { DeploymentStatus } from "@/shared/model/deployment-info.model";
import { describeStatus, latestDeploymentObject } from "@/shared/status/registry";
import { CatchUtils } from "@/shared/utils/catch.utils";
import { appPath } from "@/shared/utils/dashboard-paths.utils";
import { ProductIcon } from "@/web/components/custom/product-icons";
import { RelativeTime } from "@/web/components/custom/relative-time";
import { Link } from "@/web/components/ui/link";
import { Loader } from "@/web/components/ui/loader";
import { Popover, PopoverContent, PopoverTrigger } from "@/web/components/ui/popover";
import { useElapsedSeconds } from "@/web/lib/hooks/use-elapsed-seconds";
import { useDeploymentActivity } from "@/web/lib/states/zustand.states";
import { cn } from "@/web/lib/utils/utils";

const activeStatuses = new Set<DeploymentStatus>(["BUILDING", "DEPLOYING", "PENDING"]);

/** Where a deploy is read: its App's panel on the Project canvas, at that deploy's log. */
const deploymentHref = ({ projectId, environmentId, appId, deploymentId }: DeploymentActivityModel) =>
    appPath({ projectId, environmentId, appId, tab: "deployments", logs: deploymentId });

const HOUR_MS = 60 * 60 * 1000;

/**
 * The design's activity pill in the top bar, while anything deploys: how many, and a list of what is in progress and
 * what finished in the last hour. It holds no logs; each row opens its App's panel on the canvas, where the log lives.
 */
export function DeploymentActivityButton() {
    const activities = useDeploymentActivity((state) => state.activities);
    const [openedAt, setOpenedAt] = useState<number>();
    const active = activities.filter(({ status }) => activeStatuses.has(status));
    // "The last hour" is read when the list opens, so it holds still while it is open.
    const recent =
        openedAt === undefined
            ? []
            : activities.filter(
                  ({ status, startedAt }) =>
                      !activeStatuses.has(status) && startedAt && openedAt - Date.parse(startedAt) < HOUR_MS,
              );
    // An open list stays while it is read, even once the last deploy finishes; closed, the pill goes with it.
    if (active.length === 0 && openedAt === undefined) return null;
    const close = () => setOpenedAt(undefined);

    return (
        <Popover open={openedAt !== undefined} onOpenChange={(open) => setOpenedAt(open ? Date.now() : undefined)}>
            <PopoverTrigger className={cn("activity focus-visible:focus-ring", active.length === 0 && "done")}>
                {active.length > 0 ? <Loader size="sm" /> : <Done aria-hidden className="text-ok-text" />}
                <span>{active.length > 0 ? `${active.length} deploying` : "Done"}</span>
            </PopoverTrigger>
            <PopoverContent align="end" sideOffset={8} className="w-[340px] p-1">
                <div className="menu-list">
                    {active.length > 0 && <p className="menu-label">In progress</p>}
                    {active.map((activity) => (
                        <ActivityRow key={activity.deploymentId} activity={activity} onNavigate={close} />
                    ))}
                    {recent.length > 0 && (
                        <>
                            {active.length > 0 && <div className="menu-sep" />}
                            <p className="menu-label">Last hour</p>
                            {recent.map((activity) => (
                                <ActivityRow key={activity.deploymentId} activity={activity} onNavigate={close} />
                            ))}
                        </>
                    )}
                </div>
                <div className="menu-sep" />
                <Link href="/deployments" onClick={close} className="menu-item">
                    <ProductIcon.deployment aria-hidden />
                    <span>All Deployments</span>
                </Link>
            </PopoverContent>
        </Popover>
    );
}

/** The row's mark, centred on its first line of text. */
function ActivityMark({ status }: { status: DeploymentStatus }) {
    return <span className="flex h-lh shrink-0 items-center">{markOf(status)}</span>;
}

function markOf(status: DeploymentStatus) {
    if (activeStatuses.has(status)) return <Loader size="sm" />;
    if (status === "ERROR") return <Failed aria-hidden className="text-danger-text" />;
    return <Done aria-hidden className="text-ok-text" />;
}

function ActivityRow({ activity, onNavigate }: { activity: DeploymentActivityModel; onNavigate: () => void }) {
    const active = activeStatuses.has(activity.status);
    const elapsed = useElapsedSeconds(activity.startedAt, active);
    const word = describeStatus(latestDeploymentObject(activity.status), activity.status).label;
    return (
        <Link href={deploymentHref(activity)} onClick={onNavigate} className="menu-item items-start py-2">
            <ActivityMark status={activity.status} />
            <span className="stack-2 min-w-0 flex-1">
                <span className="truncate">
                    {activity.appName} <span className="font-normal text-ink-3">· {activity.projectName}</span>
                </span>
                <span className="truncate">
                    {word}
                    {active && elapsed !== undefined && ` · ${formatClock(elapsed)}`}
                </span>
            </span>
            {!active && activity.startedAt && (
                <span className="meta">
                    <RelativeTime at={activity.startedAt} />
                </span>
            )}
        </Link>
    );
}

/**
 * Watches deploy activity from anywhere in the app and speaks up only when a deploy fails, with a
 * way straight to its log. Success needs no toast: the card and the pill already show it.
 */
export default function DeploymentActivityWatcher() {
    const navigate = useNavigate();
    const activities = useDeploymentActivity((state) => state.activities);
    const seen = useRef(new Map<string, DeploymentStatus>());
    useEffect(() => {
        for (const activity of activities) {
            const previous = seen.current.get(activity.deploymentId);
            seen.current.set(activity.deploymentId, activity.status);
            if (activity.status !== "ERROR" || !previous || !activeStatuses.has(previous)) continue;
            toast.error(`${activity.appName} failed to deploy`, {
                id: `deploy-failed-${activity.deploymentId}`,
                description: activity.projectName,
                action: {
                    label: "View logs",
                    onClick: () =>
                        CatchUtils.detach(navigate({ href: deploymentHref(activity) }), "Opening the deployment log"),
                },
            });
        }
    }, [activities, navigate]);
    return null;
}

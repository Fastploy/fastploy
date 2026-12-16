import { IconChevronRight as ChevronRight } from "@tabler/icons-react";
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
import { Button } from "@/web/components/ui/button";
import { Link } from "@/web/components/ui/link";
import { Popover, PopoverContent, PopoverTrigger } from "@/web/components/ui/popover";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/web/components/ui/tooltip";
import { useElapsedSeconds } from "@/web/lib/hooks/use-elapsed-seconds";
import { useDeploymentActivity } from "@/web/lib/states/zustand.states";
import { statusDotClass } from "@/web/lib/utils/status-dot.utils";
import { cn } from "@/web/lib/utils/utils";

const activeStatuses = new Set<DeploymentStatus>(["BUILDING", "DEPLOYING", "PENDING"]);

/** Where a deploy is read: its App's panel on the Project canvas, at that deploy's log. */
const deploymentHref = ({ projectId, environmentId, appId, deploymentId }: DeploymentActivityModel) =>
    appPath({ projectId, environmentId, appId, tab: "deployments", logs: deploymentId });

function useActiveCount() {
    return useDeploymentActivity(
        ({ activities }) => activities.filter(({ status }) => activeStatuses.has(status)).length,
    );
}

/**
 * The header's deploy activity: recent deploys across Projects in a small list. It holds no logs;
 * each row opens its App's panel on the canvas, where the log lives.
 */
export function DeploymentActivityButton() {
    const activities = useDeploymentActivity((state) => state.activities);
    const clearActivities = useDeploymentActivity((state) => state.clearActivities);
    const [panelOpen, setPanelOpen] = useState(false);
    const activeCount = useActiveCount();
    const label = activeCount > 0 ? `Deployments, ${activeCount} in progress` : "Deployments";

    return (
        <Popover open={panelOpen} onOpenChange={setPanelOpen}>
            <Tooltip>
                <TooltipTrigger asChild>
                    <PopoverTrigger asChild>
                        <Button variant="ghost" size="icon" aria-label={label} className="relative">
                            <ProductIcon.deployment />
                            {activeCount > 0 && (
                                <span className="absolute right-1.5 top-1.5 flex size-1.5">
                                    <span className="absolute inline-flex size-full animate-ping rounded-full bg-info opacity-75" />
                                    <span className="relative inline-flex size-1.5 rounded-full bg-info" />
                                </span>
                            )}
                        </Button>
                    </PopoverTrigger>
                </TooltipTrigger>
                <TooltipContent>
                    {activeCount > 0
                        ? `${activeCount} ${activeCount === 1 ? "Deployment" : "Deployments"} in progress`
                        : "Deployments"}
                </TooltipContent>
            </Tooltip>
            <PopoverContent align="end" sideOffset={8} className="w-[340px] overflow-hidden p-0">
                <div className="flex items-center justify-between gap-3 border-b px-4 py-3">
                    <p className="text-heading-14">Deployments</p>
                    {activities.length > 0 && (
                        <Button
                            variant="ghost"
                            size="sm"
                            className="h-7 px-2 text-muted-foreground"
                            onClick={clearActivities}
                        >
                            Clear
                        </Button>
                    )}
                </div>
                {activities.length === 0 ? (
                    <p className="px-4 py-8 text-center text-copy-13 text-muted-foreground">No recent Deployments</p>
                ) : (
                    <ul className="max-h-[min(420px,60vh)] overflow-y-auto p-2">
                        {activities.map((activity) => (
                            <li key={activity.deploymentId}>
                                <ActivityRow activity={activity} onNavigate={() => setPanelOpen(false)} />
                            </li>
                        ))}
                    </ul>
                )}
                <div className="border-t px-4 py-3">
                    <Link
                        href="/deployments"
                        onClick={() => setPanelOpen(false)}
                        className="flex items-center justify-between text-label-13 text-muted-foreground transition-colors duration-fast hover:text-foreground"
                    >
                        All deployments <ChevronRight className="size-4" aria-hidden="true" />
                    </Link>
                </div>
            </PopoverContent>
        </Popover>
    );
}

function ActivityRow({ activity, onNavigate }: { activity: DeploymentActivityModel; onNavigate: () => void }) {
    const active = activeStatuses.has(activity.status);
    const elapsed = useElapsedSeconds(activity.startedAt, active);
    const when = active
        ? elapsed !== undefined && formatClock(elapsed)
        : activity.startedAt && <RelativeTime at={activity.startedAt} />;
    return (
        <Link
            href={deploymentHref(activity)}
            onClick={onNavigate}
            className="flex items-center gap-3 rounded-lg px-3 py-2 outline-none transition-colors duration-fast hover:bg-surface-active focus-visible:bg-surface-active"
        >
            <span className={cn("size-2 shrink-0 rounded-full", statusDotClass(activity.status))} />
            <span className="min-w-0 flex-1">
                <span className="block truncate text-heading-14">{activity.appName}</span>
                <span className="block truncate text-copy-13 text-muted-foreground">{activity.projectName}</span>
            </span>
            <span className="flex shrink-0 flex-col items-end">
                <span
                    className={cn(
                        "text-label-13",
                        active ? "text-info" : activity.status === "ERROR" ? "text-danger" : "text-muted-foreground",
                    )}
                >
                    {describeStatus(latestDeploymentObject(activity.status), activity.status).label}
                </span>
                <span className="text-label-12 tabular-nums text-muted-foreground">{when}</span>
            </span>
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

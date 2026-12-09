import { useShallow } from "zustand/react/shallow";
import type { AppLiveStatusModel } from "@/shared/model/app-live-status.model";
import { isInProgress } from "@/shared/status/tone";
import { useAppStatus } from "@/web/lib/states/zustand.states";
import { MultiStateProgress } from "./multi-state-progress";

interface ProjectStatusIndicatorProps {
    projectId: string;
    /** From the page itself: a Project without Apps needs no live status to say so. */
    appCount: number;
}

/**
 * How many Apps the Project has. The page's own number comes from a cached query, so once the live
 * status has loaded it wins and the card cannot say "2 Apps" over "3 of 3 Apps running".
 */
export function useProjectAppCount(projectId: string, appCount: number) {
    return useAppStatus((state) => (state.isLoading ? appCount : projectStatuses(state.appStatus, projectId).length));
}

function projectStatuses(appStatus: Map<string, AppLiveStatusModel>, projectId: string) {
    return Array.from(appStatus.values()).filter((status) => status.projectId === projectId);
}

/** Counts only: a card renders again when one of them changes, not on every status message. */
function summarize(appStatus: Map<string, AppLiveStatusModel>, projectId: string) {
    const statuses = projectStatuses(appStatus, projectId);
    const count = (match: (status: string) => boolean) =>
        statuses.filter(({ deploymentStatus }) => match(deploymentStatus)).length;
    return {
        total: statuses.length,
        running: count((status) => status === "DEPLOYED"),
        working: count(isInProgress),
        failed: count((status) => status === "ERROR"),
    };
}

/** How many of a Project's Apps are running, as a sentence over a segmented bar. */
export default function ProjectStatusIndicator({ projectId, appCount }: ProjectStatusIndicatorProps) {
    const isLoading = useAppStatus((state) => state.isLoading);
    const summary = useAppStatus(useShallow((state) => summarize(state.appStatus, projectId)));

    if (appCount > 0 && isLoading) {
        return <p className="text-copy-13 text-muted-foreground">Checking status…</p>;
    }
    if (appCount === 0 || summary.total === 0) {
        return <p className="text-copy-13 text-muted-foreground">No Apps yet</p>;
    }

    const percent = (value: number) => (value / summary.total) * 100;
    return (
        <div className="space-y-2">
            <p className="text-copy-13 text-muted-foreground">
                {summary.running} of {summary.total} {summary.total === 1 ? "App" : "Apps"} running
                {summary.failed > 0 && <span className="text-danger"> · {summary.failed} failed</span>}
            </p>
            <MultiStateProgress
                segments={[
                    { value: percent(summary.running), tone: "success" as const },
                    { value: percent(summary.working), tone: "info" as const },
                    { value: percent(summary.failed), tone: "danger" as const },
                ].filter(({ value }) => value > 0)}
            />
        </div>
    );
}

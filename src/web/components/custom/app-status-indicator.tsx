import type { AppLiveStatusModel } from "@/shared/model/app-live-status.model";
import { describeStatus } from "@/shared/status/registry";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/web/components/ui/tooltip";
import { useAppStatus } from "@/web/lib/states/zustand.states";
import { confirmingNote, partlyReady } from "@/web/lib/utils/app-replicas.utils";
import { statusDotClass } from "@/web/lib/utils/status-dot.utils";
import { cn } from "@/web/lib/utils/utils";

interface AppStatusIndicatorProps {
    appId: string;
    showLabel?: boolean;
    /** An App that was never deployed reads as new, not as one somebody stopped. */
    neverDeployed?: boolean;
}

type StatusReading = { label: string; tooltip?: string; dotClass: string };

/** An App's live state as a dot and, optionally, its word. The only place that state is drawn. */
export default function AppStatusIndicator({ appId, showLabel, neverDeployed }: AppStatusIndicatorProps) {
    const liveStatus = useAppStatus((state) => state.appStatus.get(appId));
    const isLoading = useAppStatus((state) => state.isLoading);
    const { label, tooltip, dotClass } = readStatus(liveStatus, isLoading, neverDeployed);
    const indicator = (
        <span className="flex w-fit items-center gap-2">
            <span className={cn("size-2 rounded-full", dotClass)} />
            {showLabel && <span className="text-xs text-muted-foreground">{label}</span>}
        </span>
    );
    if (!tooltip) return indicator;

    return (
        <Tooltip>
            <TooltipTrigger asChild>{indicator}</TooltipTrigger>
            <TooltipContent>
                <p className="whitespace-pre-line">{tooltip}</p>
            </TooltipContent>
        </Tooltip>
    );
}

/** The one place that turns a live status into the words and colour every surface shows. */
function readStatus(
    status: AppLiveStatusModel | undefined,
    isLoading: boolean,
    neverDeployed?: boolean,
): StatusReading {
    if (isNotDeployed(status, neverDeployed)) return { label: "Not deployed", dotClass: "bg-border" };
    // Not loaded yet is not a failure: stay neutral until the first status arrives.
    if (isLoading) return { label: "Checking…", tooltip: "Loading status", dotClass: "bg-border animate-pulse" };
    if (!status) {
        return {
            label: "Unknown",
            tooltip: "Status unavailable. Fastploy could not reach the Compute.",
            dotClass: "bg-border",
        };
    }
    const partly = partlyReady(status);
    if (partly) {
        // The runtime's own words only after the plain first line.
        const tooltip = [`${partly}. The App runs on the ready ones.`, status.serverReason, status.notReadyReason]
            .filter(Boolean)
            .join("\n");
        return { label: `Running · ${partly}`, tooltip, dotClass: statusDotClass("PARTIAL") };
    }
    const { deploymentStatus } = status;
    const label = describeStatus("app", deploymentStatus).label;
    return { label, tooltip: settledTooltip(status, label), dotClass: statusDotClass(deploymentStatus) };
}

/** How many Replicas run, or for an Unknown App which Server doesn't answer. */
function settledTooltip(status: AppLiveStatusModel, label: string) {
    const { deploymentStatus, readyReplicas = 0, replicas = 0, serverReason } = status;
    if (deploymentStatus === "DEPLOYED" || deploymentStatus === "DEPLOYING")
        return [`${readyReplicas} of ${replicas} Replicas running`, confirmingNote(status)].filter(Boolean).join("\n");
    return (deploymentStatus === "UNKNOWN" && serverReason) || label;
}

/** A stopped App keeps its Deployment at zero Replicas; one with none was never deployed. */
function isNotDeployed(status: AppLiveStatusModel | undefined, neverDeployed?: boolean) {
    if (!status) return !!neverDeployed;
    return status.deploymentStatus === "SHUTDOWN" && (!status.hasDeployment || !!neverDeployed);
}

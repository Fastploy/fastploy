import type { BuildJobStatus } from "@/shared/model/build-job";
import type { StatusTone } from "@/shared/status/tone";
import { StatusBadge } from "@/web/components/ui/status-badge";

/** A build is a run: Queued, Building, then Built or Failed. */
type BuildStatusWords = { label: string; tone: StatusTone; busy?: boolean };

const BUILD_STATUS: Record<string, BuildStatusWords> = {
    PENDING: { label: "Queued", tone: "info", busy: true },
    RUNNING: { label: "Building", tone: "info", busy: true },
    SUCCEEDED: { label: "Built", tone: "success" },
    FAILED: { label: "Failed", tone: "destructive" },
};
const UNKNOWN: BuildStatusWords = { label: "Unknown", tone: "neutral" };

/** One build status badge for the whole product. A build whose deploy failed reads as Failed. */
export default function BuildStatusBadge({
    children,
    deploymentFailed,
}: {
    children: BuildJobStatus;
    deploymentFailed?: boolean;
}) {
    const status = deploymentFailed ? BUILD_STATUS.FAILED : (BUILD_STATUS[children] ?? UNKNOWN);
    return (
        <StatusBadge tone={status.tone} busy={status.busy}>
            {status.label}
        </StatusBadge>
    );
}

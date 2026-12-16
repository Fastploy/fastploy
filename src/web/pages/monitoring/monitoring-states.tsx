import { usePermissions } from "@/web/lib/permissions/use-permissions";
import { ConnectComputeDialog } from "../compute/compute-dialogs";

/** The design's empty chart: an axis and a dashed line still to be drawn. */
function EmptyChartArt() {
    return (
        <svg className="art" width="120" height="64" viewBox="0 0 120 64" aria-hidden="true">
            <path d="M8 56h104M8 8v48" fill="none" stroke="currentColor" />
            <path
                d="M8 44c14 0 16-14 30-14s14 8 28 8 16-18 30-18 12 6 16 6"
                fill="none"
                stroke="currentColor"
                strokeDasharray="3 3"
            />
        </svg>
    );
}

/**
 * No Server reports usage: none is connected yet, or the Compute that has them can't be reached, which says so
 * rather than claiming there is nothing. Only a person who may add Compute is offered to.
 */
export function MonitoringEmpty({ unreachable }: { unreachable?: string }) {
    const { permissions } = usePermissions();
    if (unreachable) {
        return (
            <div className="empty monitoring-empty">
                <EmptyChartArt />
                <h3>{unreachable}</h3>
                <p>Usage shows once it's back.</p>
            </div>
        );
    }
    return (
        <div className="empty monitoring-empty">
            <EmptyChartArt />
            <h3>Nothing to monitor yet</h3>
            <p>
                Usage shows up here as soon as a Server is connected: CPU, memory, network and disk, then your Apps and
                Volumes.
            </p>
            {permissions?.can.manageCompute && (
                <div className="mt-2">
                    <ConnectComputeDialog />
                </div>
            )}
        </div>
    );
}

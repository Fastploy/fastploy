import { IconCpu as ComputeIcon } from "@tabler/icons-react";
import type { OutputOf } from "@/shared/api/client";
import type { computeContracts } from "@/shared/contracts/app/compute";
import EmptyState from "@/web/components/custom/empty-state";
import { Button } from "@/web/components/ui/button";
import { Link } from "@/web/components/ui/link";
import { LIST_ROW_LINK, ListRow, ListRowGroup } from "@/web/components/ui/list-row";
import { StatusBadge } from "@/web/components/ui/status-badge";
import { usePagedItems } from "@/web/lib/hooks/use-paged-items";
import { ConnectComputeDialog, ResumeComputeConnectionDialog } from "./compute-dialogs";
import { DisconnectComputeDialog } from "./disconnect-compute-dialog";

type ComputeSummary = OutputOf<typeof computeContracts.listComputes>[number];

export default function ComputeOverview({ computeResources }: { computeResources: ComputeSummary[] }) {
    const paged = usePagedItems(computeResources);

    if (computeResources.length === 0) {
        return (
            <EmptyState
                icon={ComputeIcon}
                title="No Compute yet"
                action={
                    <ConnectComputeDialog>
                        <Button>Connect Compute</Button>
                    </ConnectComputeDialog>
                }
            />
        );
    }

    return (
        <div>
            <ListRowGroup>
                {paged.items.map((compute) => (
                    <ListRow
                        key={compute.id}
                        density="comfortable"
                        interactive
                        className="relative flex-wrap justify-between gap-y-2"
                    >
                        <div className="min-w-0 space-y-1">
                            <div className="flex min-w-0 items-center gap-2">
                                <Link
                                    href={`/compute/${compute.id}`}
                                    className={`truncate text-label-14 text-foreground focus-visible:outline-none ${LIST_ROW_LINK}`}
                                >
                                    {compute.name}
                                </Link>
                                <StatusBadge object="compute" status={compute.status} />
                            </div>
                            <ComputeFacts compute={compute} />
                        </div>
                        <div className="flex items-center gap-4">
                            <span className="text-copy-13 text-muted-foreground tabular-nums">{counts(compute)}</span>
                            {compute.status !== "READY" && <SetupActions compute={compute} />}
                        </div>
                    </ListRow>
                ))}
            </ListRowGroup>
            {paged.pager}
        </div>
    );
}

/** Only what sets a Compute apart: its address. */
function ComputeFacts({ compute }: { compute: ComputeSummary }) {
    if (!compute.publicIpv4) return null;
    return (
        <p className="truncate text-copy-13 text-muted-foreground">
            <span className="font-mono tabular-nums">{compute.publicIpv4}</span>
        </p>
    );
}

function counts(compute: ComputeSummary) {
    const plural = (count: number, word: string) => `${count} ${word}${count === 1 ? "" : "s"}`;
    return [
        compute.serverCount === undefined ? undefined : plural(compute.serverCount, "Server"),
        plural(compute.environmentCount, "Environment"),
        plural(compute.appCount, "App"),
    ]
        .filter(Boolean)
        .join(" · ");
}

/** A connected Compute opens on click and keeps its removal in Settings; one that never connected acts here. */
function SetupActions({ compute }: { compute: ComputeSummary }) {
    return (
        <div className="relative z-raised flex items-center gap-2">
            {compute.status !== "DECOMMISSIONING" && (
                <ResumeComputeConnectionDialog computeId={compute.id} computeName={compute.name}>
                    <Button size="sm">{connectionLabel(compute.status)}</Button>
                </ResumeComputeConnectionDialog>
            )}
            {/* A Compute that connected once is removed from its Settings, like a connected one. */}
            {compute.status !== "UNREACHABLE" && (
                <DisconnectComputeDialog
                    computeId={compute.id}
                    computeName={compute.name}
                    environmentCount={compute.environmentCount}
                    decommissioning={compute.status === "DECOMMISSIONING"}
                >
                    {compute.status === "DECOMMISSIONING" ? (
                        <Button variant="outline" size="sm">
                            View progress
                        </Button>
                    ) : (
                        <Button variant="ghost" size="sm" className="text-danger hover:text-danger">
                            Remove
                        </Button>
                    )}
                </DisconnectComputeDialog>
            )}
        </div>
    );
}

function connectionLabel(status: string) {
    return status === "CONNECTING" ? "Continue setup" : "Reconnect";
}

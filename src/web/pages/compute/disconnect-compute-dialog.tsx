import type React from "react";
import { projectPath } from "@/shared/utils/dashboard-paths.utils";
import RetryNotice from "@/web/components/custom/retry-notice";
import { Button } from "@/web/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/web/components/ui/card";
import {
    Dialog,
    DialogBody,
    DialogContent,
    DialogDescription,
    DialogFooter,
    DialogHeader,
    DialogTitle,
    DialogTrigger,
} from "@/web/components/ui/dialog";
import { Link } from "@/web/components/ui/link";
import { useDateFormat } from "@/web/lib/hooks/use-date-format";
import { ComputeCleanupProgress, ComputeRemovalOptions } from "./compute-removal-content";
import { useComputeRemoval } from "./use-compute-removal";

const removalDescriptions = {
    DRAFT: "Discards this unfinished setup and its setup codes. Nothing on the Servers is erased.",
    MANAGED: "Removes this Compute from Fastploy.",
    UNMANAGED:
        "Fastploy has no Server of this Compute on record. Forget it here, then clean up by hand any machine that still runs Fastploy.",
};

export function DisconnectComputeDialog({
    computeId,
    computeName,
    environmentCount,
    projects = [],
    decommissioning = false,
    children,
}: {
    computeId: string;
    computeName: string;
    environmentCount: number;
    /** The Projects whose Environments run here, so the dialog can point at what blocks removal. */
    projects?: { id: string; name: string }[];
    decommissioning?: boolean;
    children: React.ReactNode;
}) {
    const state = useComputeRemoval(computeId, decommissioning);
    const count = state.context?.environmentCount ?? environmentCount;
    const blocked = count > 0 || !state.context || Boolean(state.context.backupsKeptUntil);
    const kind = state.context?.kind;
    return (
        <Dialog open={state.open} onOpenChange={state.changeOpen}>
            <DialogTrigger asChild>{children}</DialogTrigger>
            <DialogContent>
                <DialogHeader>
                    <DialogTitle>
                        {state.started ? uninstallingTitle(state.progress.totalNodes) : `Remove ${computeName}?`}
                    </DialogTitle>
                    <DialogDescription>
                        {state.started ? computeName : kind ? removalDescriptions[kind] : "Checking…"}
                    </DialogDescription>
                </DialogHeader>
                <DialogBody>
                    <fieldset disabled={state.pending} className="space-y-4">
                        <RemovalBody
                            state={state}
                            computeId={computeId}
                            computeName={computeName}
                            count={count}
                            projects={projects}
                        />
                    </fieldset>
                </DialogBody>
                <DialogFooter>
                    <Button variant="outline" disabled={state.pending} onClick={() => state.changeOpen(false)}>
                        {state.started ? "Close" : "Cancel"}
                    </Button>
                    {!state.started && (
                        <Button
                            variant="destructive"
                            disabled={blocked || state.pending || state.removal.confirmation !== computeName}
                            onClick={() => void state.remove()}
                        >
                            {removalLabel(state)}
                        </Button>
                    )}
                </DialogFooter>
            </DialogContent>
        </Dialog>
    );
}

type RemovalState = ReturnType<typeof useComputeRemoval>;

function BackupsKeptNotice({ until }: { until: string }) {
    const { formatDateTime } = useDateFormat();
    return (
        <p>
            Backups of databases deleted from this Compute stay restorable until {formatDateTime(until)}. Remove the
            Compute after that.
        </p>
    );
}

function uninstallingTitle(servers: number) {
    return servers > 0
        ? `Uninstalling Fastploy from ${servers} Server${servers === 1 ? "" : "s"}`
        : "Uninstalling Fastploy";
}

/** The page of a Compute being decommissioned: its cleanup, followed in place until the Compute is gone. */
export function DecommissionProgress({ computeId, computeName }: { computeId: string; computeName: string }) {
    const state = useComputeRemoval(computeId, true);
    return (
        <Card>
            <CardHeader>
                <CardTitle>{uninstallingTitle(state.progress.totalNodes)}</CardTitle>
            </CardHeader>
            <CardContent>
                <fieldset disabled={state.pending}>
                    <ComputeCleanupProgress
                        progress={state.progress}
                        computeName={computeName}
                        confirmation={state.forceConfirmation}
                        onConfirmationChange={state.setForceConfirmation}
                        retry={state.retry}
                        forceForget={state.forceForget}
                    />
                </fieldset>
            </CardContent>
        </Card>
    );
}

function removalLabel(state: RemovalState) {
    if (state.pending) return "Removing…";
    if (state.context?.kind === "DRAFT") return "Remove setup";
    if (state.context?.kind === "UNMANAGED" || state.removal.mode === "FORGET") return "Forget Compute";
    return "Decommission Compute";
}

function RemovalBody({
    state,
    computeId,
    computeName,
    count,
    projects,
}: {
    state: RemovalState;
    computeId: string;
    computeName: string;
    count: number;
    projects: { id: string; name: string }[];
}) {
    if (state.started)
        return (
            <ComputeCleanupProgress
                progress={state.progress}
                computeName={computeName}
                confirmation={state.forceConfirmation}
                onConfirmationChange={state.setForceConfirmation}
                retry={state.retry}
                forceForget={state.forceForget}
            />
        );
    if (count > 0)
        return (
            <div className="space-y-2">
                <p>Move or delete the {count === 1 ? "Environment" : `${count} Environments`} on this Compute first.</p>
                {projects.length > 0 ? (
                    <ul className="space-y-1">
                        {projects.map((project) => (
                            <li key={project.id}>
                                <Link
                                    className="text-foreground underline underline-offset-4"
                                    href={projectPath(project.id)}
                                >
                                    {project.name}
                                </Link>
                            </li>
                        ))}
                    </ul>
                ) : (
                    <Link className="text-foreground underline underline-offset-4" href="/projects">
                        Open Projects
                    </Link>
                )}
            </div>
        );
    if (state.contextError) return <RetryNotice message={state.contextError} onRetry={state.loadContext} />;
    if (!state.context) return <p role="status">Checking…</p>;
    if (state.context.backupsKeptUntil) return <BackupsKeptNotice until={state.context.backupsKeptUntil} />;
    return (
        <ComputeRemovalOptions
            computeId={computeId}
            computeName={computeName}
            kind={state.context.kind}
            value={state.removal}
            onChange={(patch) => state.setRemoval((current) => ({ ...current, ...patch }))}
        />
    );
}

import { IconMaximize as Expand, IconTerminal2Filled as Terminal } from "@tabler/icons-react";
import { useMemo, useState } from "react";
import type { AppExtendedModel } from "@/shared/model/app-extended.model";
import { type ReplicaInfoModel, replicaLabel } from "@/shared/model/replica-info.model";
import { RolePermissionEnum } from "@/shared/model/role-extended.model";
import EmptyState from "@/web/components/custom/empty-state";
import { LogsDialog } from "@/web/components/custom/logs-overlay";
import LogsStreamed from "@/web/components/custom/logs-streamed";
import RetryNotice from "@/web/components/custom/retry-notice";
import { Button } from "@/web/components/ui/button";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/web/components/ui/select";
import { Skeleton } from "@/web/components/ui/skeleton";
import { presentFailure } from "@/web/lib/api/problem-ui";
import { useLiveReplicas } from "@/web/lib/hooks/use-live-replicas";
import { TerminalDialog } from "./terminal-overlay";

/**
 * The App's console: one Replica's output as it arrives, with the Replica picked, its terminal and the full screen
 * on the console's own bar, as the design's panel draws it.
 */
export default function Logs({ app, role }: { app: AppExtendedModel; role: RolePermissionEnum }) {
    const [selectedReplicaId, setSelectedReplicaId] = useState<string>();
    // The fullscreen dialog streams the same Replica; one stream at a time.
    const [fullscreen, setFullscreen] = useState(false);
    const { data: replicas, error, refetch } = useLiveReplicas(app.id);

    const selectedReplica = replicas?.find((replica) => replica.replicaId === selectedReplicaId) ?? replicas?.[0];
    // The same elements between polls, so the console does not render its lines again for them.
    const lead = useMemo(
        () =>
            replicas &&
            selectedReplica && (
                <ReplicaPicker replicas={replicas} selected={selectedReplica} onSelect={setSelectedReplicaId} />
            ),
        [replicas, selectedReplica],
    );
    const tools = useMemo(
        () =>
            selectedReplica && (
                <ReplicaTools role={role} replicaId={selectedReplica.replicaId} onFullscreenChange={setFullscreen} />
            ),
        [role, selectedReplica],
    );

    return (
        <section aria-label="Logs" className="flex flex-col gap-3">
            {!replicas &&
                (error ? (
                    <RetryNotice message={presentFailure(error).summary} onRetry={refetch} />
                ) : (
                    <Skeleton role="status" aria-label="Loading logs" className="h-40 w-full" />
                ))}
            {replicas && replicas.length === 0 && <EmptyState size="sm" title="No running Replicas" />}
            {/* The console stays mounted under the fullscreen dialog, which its bar opens, but streams nothing then. */}
            {selectedReplica && (
                <div data-logs-console className="flex min-h-96 flex-1 flex-col">
                    <LogsStreamed
                        replicaId={fullscreen ? undefined : selectedReplica.replicaId}
                        lead={lead}
                        tools={tools}
                        fullHeight
                    />
                </div>
            )}
        </section>
    );
}

/** Which Replica the console reads, by its number, state and Server; only when there are several. */
function ReplicaPicker({
    replicas,
    selected,
    onSelect,
}: {
    replicas: ReplicaInfoModel[];
    selected: ReplicaInfoModel;
    onSelect: (replicaId: string) => void;
}) {
    if (replicas.length < 2) return null;
    return (
        <Select value={selected.replicaId} onValueChange={onSelect}>
            <SelectTrigger className="h-8 w-auto min-w-44 text-xs" aria-label="Replica">
                <SelectValue placeholder="Replica" />
            </SelectTrigger>
            <SelectContent>
                {replicas.map((replica, index) => (
                    <SelectItem key={replica.replicaId} value={replica.replicaId}>
                        Replica {index + 1} · {replicaLabel(replica)}
                        <span className="ml-2 font-mono text-muted-foreground">{replica.serverName}</span>
                    </SelectItem>
                ))}
            </SelectContent>
        </Select>
    );
}

/** Open the Replica's terminal, or read its logs full screen. */
function ReplicaTools({
    role,
    replicaId,
    onFullscreenChange,
}: {
    role: RolePermissionEnum;
    replicaId: string;
    onFullscreenChange: (open: boolean) => void;
}) {
    return (
        <span className="ml-auto flex items-center gap-1">
            {role === RolePermissionEnum.READWRITE && (
                <TerminalDialog terminalInfo={{ replicaId }}>
                    <Button variant="outline" size="sm">
                        <Terminal /> Terminal
                    </Button>
                </TerminalDialog>
            )}
            <LogsDialog replicaId={replicaId} onOpenChange={onFullscreenChange}>
                <Button variant="ghost" size="icon" aria-label="Fullscreen logs" title="Fullscreen">
                    <Expand />
                </Button>
            </LogsDialog>
        </span>
    );
}

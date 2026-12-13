import { IconMaximize as Expand, IconTerminal2 as Terminal } from "@tabler/icons-react";
import { useState } from "react";
import type { AppExtendedModel } from "@/shared/model/app-extended.model";
import { type ReplicaInfoModel, replicaLabel } from "@/shared/model/replica-info.model";
import { RolePermissionEnum } from "@/shared/model/role-extended.model";
import EmptyState from "@/web/components/custom/empty-state";
import { LogsDialog } from "@/web/components/custom/logs-overlay";
import LogsStreamed from "@/web/components/custom/logs-streamed";
import RetryNotice from "@/web/components/custom/retry-notice";
import { Button } from "@/web/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/web/components/ui/card";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/web/components/ui/select";
import { Skeleton } from "@/web/components/ui/skeleton";
import { presentFailure } from "@/web/lib/api/problem-ui";
import { useLiveReplicas } from "@/web/lib/hooks/use-live-replicas";
import { TerminalDialog } from "./terminal-overlay";

export default function Logs({ app, role }: { app: AppExtendedModel; role: RolePermissionEnum }) {
    const [selectedReplicaId, setSelectedReplicaId] = useState<string>();
    // The fullscreen dialog streams the same Replica; one stream at a time.
    const [fullscreen, setFullscreen] = useState(false);
    const { data: replicas, error, refetch } = useLiveReplicas(app.id);

    const selectedReplica = replicas?.find((replica) => replica.replicaId === selectedReplicaId) ?? replicas?.[0];

    return (
        <Card>
            <CardHeader
                actions={
                    selectedReplica &&
                    replicas && (
                        <ReplicaActions
                            role={role}
                            replicas={replicas}
                            selectedReplica={selectedReplica}
                            onSelect={setSelectedReplicaId}
                            onFullscreenChange={setFullscreen}
                        />
                    )
                }
            >
                <CardTitle>Logs</CardTitle>
            </CardHeader>
            <CardContent className="space-y-4">
                {!replicas &&
                    (error ? (
                        <RetryNotice message={presentFailure(error).summary} onRetry={refetch} />
                    ) : (
                        <Skeleton role="status" aria-label="Loading logs" className="h-40 w-full" />
                    ))}
                {replicas && replicas.length === 0 && <EmptyState size="sm" title="No running Replicas" />}
                {selectedReplica && !fullscreen && <LogsStreamed replicaId={selectedReplica.replicaId} />}
            </CardContent>
        </Card>
    );
}

/** Pick a Replica when there are several, open its terminal, or read its logs full screen. */
function ReplicaActions({
    role,
    replicas,
    selectedReplica,
    onSelect,
    onFullscreenChange,
}: {
    role: RolePermissionEnum;
    replicas: ReplicaInfoModel[];
    selectedReplica: ReplicaInfoModel;
    onSelect: (replicaId: string) => void;
    onFullscreenChange: (open: boolean) => void;
}) {
    return (
        <>
            {replicas.length > 1 && (
                <Select value={selectedReplica.replicaId} onValueChange={onSelect}>
                    <SelectTrigger className="h-8 w-[180px] text-xs" aria-label="Replica">
                        <SelectValue placeholder="Replica" />
                    </SelectTrigger>
                    <SelectContent>
                        {replicas.map((replica, index) => (
                            <SelectItem key={replica.replicaId} value={replica.replicaId}>
                                Replica {index + 1} · {replicaLabel(replica)}
                            </SelectItem>
                        ))}
                    </SelectContent>
                </Select>
            )}
            {role === RolePermissionEnum.READWRITE && (
                <TerminalDialog terminalInfo={{ replicaId: selectedReplica.replicaId }}>
                    <Button variant="outline" size="sm">
                        <Terminal /> Terminal
                    </Button>
                </TerminalDialog>
            )}
            <LogsDialog replicaId={selectedReplica.replicaId} onOpenChange={onFullscreenChange}>
                <Button variant="ghost" size="icon" aria-label="Fullscreen logs" title="Fullscreen">
                    <Expand />
                </Button>
            </LogsDialog>
        </>
    );
}

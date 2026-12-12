import { IconMaximize as Expand, IconTerminal2 as Terminal } from "@tabler/icons-react";
import { useEffect, useState } from "react";
import { appContracts } from "@/shared/contracts/app";
import type { AppExtendedModel } from "@/shared/model/app-extended.model";
import type { AppLiveStatusModel } from "@/shared/model/app-live-status.model";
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
import { useApiQuery } from "@/web/lib/api/use-api";
import { useAppStatus } from "@/web/lib/states/zustand.states";
import { TerminalDialog } from "./terminal-overlay";

/** What a status says about the App's Replicas; other fields change without adding or removing one. */
const replicaKey = (status: AppLiveStatusModel | undefined) =>
    status && `${status.deploymentId}:${status.deploymentStatus}:${status.replicas}:${status.readyReplicas}`;

export default function Logs({ app, role }: { app: AppExtendedModel; role: RolePermissionEnum }) {
    const [selectedReplicaId, setSelectedReplicaId] = useState<string>();
    // The fullscreen dialog streams the same Replica; one stream at a time.
    const [fullscreen, setFullscreen] = useState(false);
    // Live status reports Replicas coming and going; reading every 30 s catches one that starts after its last report.
    // A failed read keeps the Replicas shown until the next one.
    const {
        data: replicas,
        error,
        refetch,
    } = useApiQuery(appContracts.listAppReplicas, { params: { appId: app.id } }, { refetchInterval: 30_000 });

    // react-doctor-disable-next-line react-doctor/effect-needs-cleanup -- the returned cleanup unsubscribes and clears the one pending timer
    useEffect(() => {
        // One refresh half a second after the last change; a burst of status reports asks once.
        let timer: ReturnType<typeof setTimeout> | undefined;
        const unsubscribe = useAppStatus.subscribe((state, previous) => {
            if (replicaKey(state.appStatus.get(app.id)) === replicaKey(previous.appStatus.get(app.id))) return;
            clearTimeout(timer);
            timer = setTimeout(() => void refetch(), 500);
        });
        return () => {
            unsubscribe();
            clearTimeout(timer);
        };
    }, [app.id, refetch]);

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

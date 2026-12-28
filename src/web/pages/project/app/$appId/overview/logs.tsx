import {
    IconMaximize as Expand,
    IconFileTextFilled as LogsIcon,
    IconTerminal2Filled as ShellIcon,
} from "@tabler/icons-react";
import { useMemo, useState } from "react";
import type { AppExtendedModel } from "@/shared/model/app-extended.model";
import { type ReplicaInfoModel, replicaLabel } from "@/shared/model/replica-info.model";
import { RolePermissionEnum } from "@/shared/model/role-extended.model";
import EmptyState from "@/web/components/custom/empty-state";
import { ErrorBlock } from "@/web/components/custom/error-block";
import { FilterPicker } from "@/web/components/custom/filter-picker";
import { LogsDialog } from "@/web/components/custom/logs-overlay";
import LogsStreamed from "@/web/components/custom/logs-streamed";
import { Button } from "@/web/components/ui/button";
import { Skeleton } from "@/web/components/ui/skeleton";
import { presentFailure } from "@/web/lib/api/problem-ui";
import { useLiveReplicas } from "@/web/lib/hooks/use-live-replicas";
import type { LogSource } from "@/web/lib/hooks/use-replica-log-stream";
import { ShellDialog } from "./shell-dialog";

/** The picker's choice that reads every Replica as one log. */
const ALL_REPLICAS = "all";

/**
 * The App's console: its Replicas' output as it arrives, all of them in time order or one picked, with that Replica's
 * shell and the full screen on the console's own bar, as the design's panel draws it.
 */
export default function Logs({ app, role }: { app: AppExtendedModel; role: RolePermissionEnum }) {
    const [choice, setChoice] = useState(ALL_REPLICAS);
    // The fullscreen dialog streams the same Replicas; one stream each at a time.
    const [fullscreen, setFullscreen] = useState(false);
    const { data: replicas, error, refetch } = useLiveReplicas(app.id);

    const { value, picked } = pickReplicas(replicas ?? [], choice);
    const sources = useLogSources(replicas ?? [], picked);
    const single = picked.length === 1 ? picked[0] : undefined;
    // The same elements between polls, so the console does not render its lines again for them.
    const lead = useMemo(
        () => replicas && <ReplicaPicker replicas={replicas} value={value} onSelect={setChoice} />,
        [replicas, value],
    );
    const tools = useMemo(
        () =>
            sources.length > 0 && (
                <ReplicaTools
                    app={app}
                    role={role}
                    shellReplicaId={single?.replicaId}
                    sources={sources}
                    onFullscreenChange={setFullscreen}
                />
            ),
        [app, role, single?.replicaId, sources],
    );

    return (
        <section aria-label="Logs" className="flex flex-col gap-3">
            {!replicas &&
                (error ? (
                    <ErrorBlock presentation={presentFailure(error)} onRetry={refetch} />
                ) : (
                    <Skeleton role="status" aria-label="Loading logs" className="h-40 w-full" />
                ))}
            {replicas && replicas.length === 0 && (
                <EmptyState
                    size="sm"
                    icon={LogsIcon}
                    title="No logs yet"
                    description="Logs show here while the App runs."
                />
            )}
            {/* The console stays mounted under the fullscreen dialog, which its bar opens, but streams nothing then. */}
            {sources.length > 0 && (
                <div data-logs-console className="flex min-h-96 flex-1 flex-col">
                    <LogsStreamed replicas={fullscreen ? undefined : sources} lead={lead} tools={tools} fullHeight />
                </div>
            )}
        </section>
    );
}

/**
 * The Replicas the console reads: the one picked while it runs, otherwise every Replica, which is the only one when
 * there is one. A picked Replica that went away falls back to all of them.
 */
function pickReplicas(replicas: ReplicaInfoModel[], choice: string) {
    const chosen = replicas.find(({ replicaId }) => replicaId === choice);
    if (chosen && replicas.length > 1) return { value: chosen.replicaId, picked: [chosen] };
    return { value: ALL_REPLICAS, picked: replicas };
}

/**
 * The picked Replicas as the stream reads them, named by their number among the App's Replicas and their Server. The
 * list keeps its identity while the same Replicas stay picked, so a poll that changes only a Replica's state does not
 * open the streams again.
 */
function useLogSources(replicas: ReplicaInfoModel[], picked: ReplicaInfoModel[]) {
    const key = JSON.stringify(
        picked.map(
            (replica): LogSource => ({
                replicaId: replica.replicaId,
                name: `Replica ${replicas.indexOf(replica) + 1}`,
                detail: replica.serverName,
            }),
        ),
    );
    return useMemo(() => JSON.parse(key) as LogSource[], [key]);
}

/** Which Replicas the console reads: all of them, or one by its number, state and Server; only when there are several. */
function ReplicaPicker({
    replicas,
    value,
    onSelect,
}: {
    replicas: ReplicaInfoModel[];
    value: string;
    onSelect: (choice: string) => void;
}) {
    if (replicas.length < 2) return null;
    return (
        <FilterPicker
            label="Replica"
            hideLabel
            value={value}
            onChange={onSelect}
            choices={[
                { value: ALL_REPLICAS, label: `All ${replicas.length} Replicas` },
                ...replicas.map((replica, index) => ({
                    value: replica.replicaId,
                    label: `Replica ${index + 1} · ${replicaLabel(replica)} · ${replica.serverName}`,
                })),
            ]}
        />
    );
}

/** Open a shell in the picked Replica, or read the logs full screen. */
function ReplicaTools({
    app,
    role,
    shellReplicaId,
    sources,
    onFullscreenChange,
}: {
    app: AppExtendedModel;
    role: RolePermissionEnum;
    /** A shell opens in one Replica, so it shows only while one is read. */
    shellReplicaId?: string;
    sources: readonly LogSource[];
    onFullscreenChange: (open: boolean) => void;
}) {
    return (
        <span className="ml-auto flex items-center gap-1">
            {role === RolePermissionEnum.READWRITE && shellReplicaId && (
                <ShellDialog appId={app.id} appName={app.name} replicaId={shellReplicaId}>
                    <Button variant="ghost" size="icon" aria-label="Open shell" title="Open a shell in this Replica">
                        <ShellIcon />
                    </Button>
                </ShellDialog>
            )}
            <LogsDialog replicas={sources} onOpenChange={onFullscreenChange}>
                <Button variant="ghost" size="icon" aria-label="Fullscreen logs" title="Fullscreen">
                    <Expand />
                </Button>
            </LogsDialog>
        </span>
    );
}

import type { AppVolume, ObjectStorageConnection } from "@prisma/client";
import {
    IconPencil as EditIcon,
    IconPlayerPlay as Play,
    IconPlus as Plus,
    IconTrash as TrashIcon,
} from "@tabler/icons-react";
import React from "react";
import { backupsContracts } from "@/shared/contracts/app/backups";
import { formatCron } from "@/shared/format/cron";
import type { AppExtendedModel } from "@/shared/model/app-extended.model";
import type { VolumeBackupExtendedModel } from "@/shared/model/volume-backup-extended.model";
import { CollectionCard } from "@/web/components/custom/collection-card";
import { Button } from "@/web/components/ui/button";
import { ListRow, ListRowGroup } from "@/web/components/ui/list-row";
import { StatusBadge } from "@/web/components/ui/status-badge";
import { useApiMutation } from "@/web/lib/api/use-api";
import { saveThrough } from "@/web/lib/api/use-api-form";
import { useDateFormat } from "@/web/lib/hooks/use-date-format";
import { useConfirmDialog } from "@/web/lib/states/zustand.states";
import { Toast } from "@/web/lib/utils/toast.utils";
import { FileMark, useFileGuardedSave } from "../managed-by-file";
import VolumeBackupEditDialog from "./volume-backup-edit-overlay";

/** A call through the API as the result `useFileGuardedSave` and `Toast.fromAction` read. */
const asResult = <T,>(call: () => Promise<T>) => saveThrough({ mutateAsync: call })(undefined, undefined);

export default function VolumeBackupList({
    app,
    volumeBackups,
    storageConnections,
    readonly,
    isAdmin = false,
}: {
    app: AppExtendedModel;
    storageConnections: ObjectStorageConnection[];
    volumeBackups: VolumeBackupExtendedModel[];
    readonly: boolean;
    /** Only admins can add storage, so only they get a link to Integrations. */
    isAdmin?: boolean;
}) {
    const guarded = useFileGuardedSave(app.id);
    const { timeZone } = useDateFormat();
    const openDialog = useConfirmDialog((state) => state.openConfirmDialog);
    const [isLoading, setIsLoading] = React.useState(false);
    const deletePolicy = useApiMutation(backupsContracts.deleteBackupPolicy, { problems: "caller" });
    const runPolicy = useApiMutation(backupsContracts.runBackupPolicy, { problems: "caller" });
    const params = (policyId: string) => ({ params: { appId: app.id, policyId } });

    // Volumes attached from other Apps are backed up by the App that owns them.
    const ownVolumes = app.appVolumes.filter((volume) => !volume.sharedVolumeId) as AppVolume[];

    const asyncDeleteBackupPolicy = async (backup: VolumeBackupExtendedModel) => {
        const confirm = await openDialog({
            title: `Delete ${backup.name}?`,
            description: "Its Backups stay restorable on the Backups page for 7 days.",
            okButton: "Delete backup schedule",
            destructive: true,
        });
        // fastploy.yaml's backup key sets a database's schedule, never a Volume's.
        const fields = backup.kind === "VOLUME" ? [] : ["backupPolicy"];
        if (confirm)
            await guarded(fields, () =>
                Toast.fromAction(
                    () => asResult(() => deletePolicy.mutateAsync(params(backup.id))),
                    "Backup schedule deleted",
                ),
            );
    };

    // Starting a backup is safe and reversible, so it runs immediately — the toast is the feedback.
    const asyncRunBackupPolicy = async (policyId: string) => {
        setIsLoading(true);
        try {
            await Toast.fromAction(
                () => asResult(() => runPolicy.mutateAsync(params(policyId))),
                "Backup started",
                "Starting Backup…",
            );
        } finally {
            setIsLoading(false);
        }
    };

    const dialogProps = { storageConnections, volumes: ownVolumes, app, isAdmin };
    return (
        <CollectionCard
            title="Backup schedules"
            titleAccessory={<FileMark fields={["backupPolicy"]} />}
            description={null}
            empty="No backup schedules."
            count={volumeBackups.length}
            action={
                !readonly && (
                    <VolumeBackupEditDialog {...dialogProps}>
                        <Button variant="outline" size="sm">
                            <Plus /> Add backup schedule
                        </Button>
                    </VolumeBackupEditDialog>
                )
            }
        >
            <ListRowGroup role="list">
                {volumeBackups.map((backup) => (
                    <ListRow key={backup.id} role="listitem" density="comfortable" className="gap-4">
                        <div className="min-w-0 flex-1 space-y-1">
                            <div className="flex min-w-0 items-center gap-2">
                                <span className="truncate text-label-14">{backup.name}</span>
                                <StatusBadge size="sm">{backupMethodLabel(backup.kind)}</StatusBadge>
                            </div>
                            <p
                                className="truncate text-copy-13 text-muted-foreground"
                                title={`${backup.schedule} (UTC)`}
                            >
                                {formatCron(backup.schedule, timeZone)} · {retentionLabel(backup)} ·{" "}
                                {backup.storageConnection.name}
                            </p>
                        </div>
                        {!readonly && (
                            <div className="flex shrink-0 items-center gap-1">
                                <Button
                                    aria-label={`Back up ${backup.name} now`}
                                    disabled={isLoading}
                                    size="sm"
                                    variant="ghost"
                                    onClick={() => void asyncRunBackupPolicy(backup.id)}
                                >
                                    <Play /> Back up now
                                </Button>
                                <VolumeBackupEditDialog backupPolicy={backup} {...dialogProps}>
                                    <Button
                                        aria-label={`Edit ${backup.name}`}
                                        disabled={isLoading}
                                        size="icon"
                                        variant="ghost"
                                    >
                                        <EditIcon />
                                    </Button>
                                </VolumeBackupEditDialog>
                                <Button
                                    aria-label={`Delete ${backup.name}`}
                                    disabled={isLoading}
                                    size="icon"
                                    variant="ghost"
                                    onClick={() => void asyncDeleteBackupPolicy(backup)}
                                >
                                    <TrashIcon />
                                </Button>
                            </div>
                        )}
                    </ListRow>
                ))}
            </ListRowGroup>
        </CollectionCard>
    );
}

function backupMethodLabel(kind: string): string {
    if (kind === "POSTGRES_PHYSICAL") return "Continuous PostgreSQL";
    if (kind === "DATABASE_LOGICAL") return "Database";
    return "Volume";
}

function retentionLabel(backup: Pick<VolumeBackupExtendedModel, "retentionMode" | "retentionCount" | "retentionDays">) {
    if (backup.retentionMode === "TIME") return `Keeps ${backup.retentionDays} days`;
    if (backup.retentionMode === "GFS") return "Long-term history";
    return `Keeps ${backup.retentionCount}`;
}

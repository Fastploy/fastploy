import type { AppVolume } from "@prisma/client";
import {
    IconPencilFilled as EditIcon,
    IconPlayerPlayFilled as Play,
    IconCirclePlusFilled as Plus,
    IconTrashFilled as TrashIcon,
} from "@tabler/icons-react";
import React from "react";
import type { StorageChoice } from "@/shared/contracts/app/backups";
import { backupsContracts } from "@/shared/contracts/app/backups";
import type { AppExtendedModel } from "@/shared/model/app-extended.model";
import type { VolumeBackupExtendedModel } from "@/shared/model/volume-backup-extended.model";
import { CollectionCard } from "@/web/components/custom/collection-card";
import { Button } from "@/web/components/ui/button";
import { ListRow, ListRowGroup } from "@/web/components/ui/list-row";
import { StatusBadge } from "@/web/components/ui/status-badge";
import { useApiMutation } from "@/web/lib/api/use-api";
import { saveThrough } from "@/web/lib/api/use-api-form";
import { useDateFormat } from "@/web/lib/hooks/use-date-format";
import { usePermissions } from "@/web/lib/permissions/use-permissions";
import { useConfirmDialog } from "@/web/lib/states/zustand.states";
import { Toast } from "@/web/lib/utils/toast.utils";
import { BACKUP_KIND_LABELS, scheduleSummary } from "@/web/pages/backups/backup-view.utils";
import { ScheduleRestoreButton } from "@/web/pages/backups/schedule-restore";
import { ScheduleRuns } from "@/web/pages/backups/schedule-runs";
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
    storageConnections: StorageChoice[];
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
    // A database Backup restores from here as from the Backups page, for those who reach Backups.
    const restores = usePermissions().permissions?.can.accessBackups === true;

    // Volumes attached from other Apps are backed up by the App that owns them.
    const ownVolumes = app.appVolumes.filter((volume) => !volume.sharedVolumeId) as AppVolume[];

    const asyncDeleteBackupPolicy = async (backup: VolumeBackupExtendedModel) => {
        const confirm = await openDialog({
            title: `Delete ${backup.name}?`,
            description: "Its Backups are deleted with it. This can't be undone.",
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
            <ListRowGroup role="list" className="@container">
                {volumeBackups.map((backup) => (
                    <ListRow key={backup.id} role="listitem" density="comfortable" className="flex-wrap gap-4">
                        <div className="min-w-48 flex-1 space-y-1">
                            <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1">
                                <span className="min-w-0 max-w-full truncate text-label-14">{backup.name}</span>
                                <StatusBadge size="sm">{BACKUP_KIND_LABELS[backup.kind] ?? backup.kind}</StatusBadge>
                                {(!backup.enabled || backup.databaseStopped) && (
                                    <StatusBadge tone="neutral" size="sm">
                                        {backup.enabled ? "Paused while database is stopped" : "Paused"}
                                    </StatusBadge>
                                )}
                            </div>
                            <p
                                className="truncate text-copy-13 text-muted-foreground"
                                title={`${backup.schedule} (UTC)`}
                            >
                                {scheduleSummary(backup, timeZone)} · {backup.storageConnection.name}
                            </p>
                            <ScheduleRuns lastRun={backup.lastRun} nextRunAt={backup.nextRunAt} />
                        </div>
                        {!readonly && (
                            <div className="flex shrink-0 items-center gap-1">
                                {restores && backup.kind === "DATABASE_LOGICAL" && (
                                    <ScheduleRestoreButton policyId={backup.id} name={backup.name} />
                                )}
                                <Button
                                    aria-label={`Back up ${backup.name} now`}
                                    disabled={isLoading || !backup.enabled || backup.databaseStopped}
                                    size="sm"
                                    variant="ghost"
                                    onClick={() => void asyncRunBackupPolicy(backup.id)}
                                >
                                    <Play /> <span className="hidden @lg:inline">Back up now</span>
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

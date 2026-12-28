import type { AppVolume } from "@prisma/client";
import {
    IconHistory as HistoryIcon,
    IconCirclePlusFilled as Plus,
    IconArrowBackUp as RestoreIcon,
    IconTrashFilled as TrashIcon,
} from "@tabler/icons-react";
import React from "react";
import { appContracts } from "@/shared/contracts/app";
import type { RestorePoint } from "@/shared/contracts/app/app-storage";
import EmptyState from "@/web/components/custom/empty-state";
import { ErrorBlock } from "@/web/components/custom/error-block";
import { TechnicalDetails } from "@/web/components/custom/technical-details";
import { Button } from "@/web/components/ui/button";
import {
    Dialog,
    DialogBody,
    DialogContent,
    DialogDescription,
    DialogHeader,
    DialogTitle,
    DialogTrigger,
} from "@/web/components/ui/dialog";
import { ListRow, ListRowGroup } from "@/web/components/ui/list-row";
import { SkeletonRows } from "@/web/components/ui/skeleton";
import { StatusBadge } from "@/web/components/ui/status-badge";
import { presentFailure } from "@/web/lib/api/problem-ui";
import { useApiMutation, useApiQuery } from "@/web/lib/api/use-api";
import { useDateFormat } from "@/web/lib/hooks/use-date-format";
import { useConfirmDialog } from "@/web/lib/states/zustand.states";
import { Toast } from "@/web/lib/utils/toast.utils";
import { restorePointDetail } from "./restore-points.utils";

/** While the Server saves a restore point, the list reads again this often; no live change announces it. */
const SAVING_REFRESH_MS = 3_000;

/**
 * A Volume's restore points: the Volume as it was, kept on its Server. Saving one takes a moment and no
 * room until the Volume changes; restoring one saves the Volume as it is now first, so the restore can be undone.
 */
export function RestorePointsDialog({
    volume,
    readonly,
    children,
}: {
    volume: Pick<AppVolume, "id" | "containerMountPath">;
    readonly: boolean;
    children: React.ReactNode;
}) {
    const [open, setOpen] = React.useState(false);
    return (
        <Dialog open={open} onOpenChange={setOpen}>
            <DialogTrigger asChild>{children}</DialogTrigger>
            <DialogContent size="md">
                <DialogHeader actions={!readonly && <SaveRestorePoint volumeId={volume.id} />}>
                    <DialogTitle>Restore points of {volume.containerMountPath}</DialogTitle>
                    <DialogDescription>
                        The Volume as it was, kept on its Server for a quick restore. A Server keeps up to 10 of each
                        Volume, and deletes the oldest when it runs short of disk space. Backups are the copies that
                        survive losing the Server.
                    </DialogDescription>
                </DialogHeader>
                <DialogBody className="mt-4 border-t p-0">
                    <RestorePointList volume={volume} readonly={readonly} />
                </DialogBody>
            </DialogContent>
        </Dialog>
    );
}

function SaveRestorePoint({ volumeId }: { volumeId: string }) {
    const create = useApiMutation(appContracts.createRestorePoint, { problems: "caller" });
    return (
        <Button
            variant="outline"
            size="sm"
            disabled={create.isPending}
            onClick={() =>
                void Toast.fromMutation(
                    () => create.mutateAsync({ params: { volumeId }, body: {} }),
                    "Saving restore point",
                    "Saving restore point…",
                )
            }
        >
            <Plus /> Save restore point
        </Button>
    );
}

/** Mounted only while the dialog is open, so each opening lists what the Server keeps now. */
function RestorePointList({
    volume,
    readonly,
}: {
    volume: Pick<AppVolume, "id" | "containerMountPath">;
    readonly: boolean;
}) {
    const {
        data: points,
        error,
        refetch,
    } = useApiQuery(
        appContracts.listRestorePoints,
        { params: { volumeId: volume.id } },
        {
            refetchOnMount: "always",
            refetchInterval: ({ state }) =>
                state.data?.some((point) => point.state === "PENDING") ? SAVING_REFRESH_MS : false,
        },
    );
    if (error && !points) return <ErrorBlock presentation={presentFailure(error)} onRetry={refetch} className="m-6" />;
    if (!points) return <SkeletonRows className="m-6" label="Loading restore points" />;
    if (points.length === 0)
        return <EmptyState size="sm" icon={HistoryIcon} title="No restore points yet" className="m-6" />;
    return (
        <ListRowGroup role="list">
            {points.map((point) => (
                <RestorePointRow key={point.id} point={point} volume={volume} readonly={readonly} />
            ))}
        </ListRowGroup>
    );
}

function RestorePointRow({
    point,
    volume,
    readonly,
}: {
    point: RestorePoint;
    volume: Pick<AppVolume, "containerMountPath">;
    readonly: boolean;
}) {
    const { formatDateTime } = useDateFormat();
    const openDialog = useConfirmDialog((state) => state.openConfirmDialog);
    const restore = useApiMutation(appContracts.restoreRestorePoint, { problems: "caller" });
    const remove = useApiMutation(appContracts.deleteRestorePoint, { problems: "caller" });
    const params = { params: { snapshotId: point.id } };
    const when = formatDateTime(point.createdAt);
    const busy = restore.isPending || remove.isPending;

    const confirmRestore = async () => {
        const confirmed = await openDialog({
            title: `Restore ${volume.containerMountPath} to ${when}?`,
            description:
                "The App stops, Fastploy saves the Volume as it is now, and the App starts on the Volume as it was then. Undo restore on the Backups page brings back everything the App wrote until it stopped, for up to 7 days, or less if the Server runs short of space.",
            okButton: "Restore Volume",
            destructive: true,
        });
        if (confirmed) await Toast.fromMutation(() => restore.mutateAsync(params), "Restore started", "Starting…");
    };
    const confirmDelete = async () => {
        const confirmed = await openDialog({
            title: `Delete the restore point of ${when}?`,
            description: "The Server deletes it. Backups of this Volume stay.",
            okButton: "Delete restore point",
            destructive: true,
        });
        if (confirmed) await Toast.fromMutation(() => remove.mutateAsync(params), "Restore point deleted");
    };

    return (
        <ListRow role="listitem" density="comfortable" className="gap-4">
            <div className="min-w-0 flex-1 space-y-1">
                <div className="flex min-w-0 items-center gap-2">
                    <span className="truncate text-label-14">{point.label ?? when}</span>
                    <StatusBadge object="restorePoint" status={point.state} size="sm" />
                </div>
                <p className="truncate text-copy-13 text-muted-foreground">{restorePointDetail(point, when)}</p>
                {point.state === "FAILED" && point.error && <TechnicalDetails>{point.error}</TechnicalDetails>}
            </div>
            {!readonly && point.kind !== "PRE_UPGRADE" && (
                <div className="flex shrink-0 items-center gap-1">
                    <Button
                        variant="ghost"
                        size="sm"
                        aria-label={`Restore ${volume.containerMountPath} to ${when}`}
                        disabled={busy || point.state !== "READY"}
                        onClick={() => void confirmRestore()}
                    >
                        <RestoreIcon /> Restore
                    </Button>
                    <Button
                        variant="ghost"
                        size="icon"
                        aria-label={`Delete the restore point of ${when}`}
                        disabled={busy}
                        onClick={() => void confirmDelete()}
                    >
                        <TrashIcon />
                    </Button>
                </div>
            )}
        </ListRow>
    );
}

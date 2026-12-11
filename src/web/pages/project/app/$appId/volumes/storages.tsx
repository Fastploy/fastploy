import type { AppVolume } from "@prisma/client";
import {
    IconDatabase as Disk,
    IconDownload as Download,
    IconPencil as EditIcon,
    IconHistory as HistoryIcon,
    IconLoader2 as Loader,
    IconArrowsExchange as MoveIcon,
    IconPlus as Plus,
    IconShare3 as Share2,
    IconTrash as TrashIcon,
    IconLinkOff as Unlink,
} from "@tabler/icons-react";
import React from "react";
import { appContracts } from "@/shared/contracts/app";
import type { AppExtendedModel } from "@/shared/model/app-extended.model";
import { required } from "@/shared/utils/required.utils";
import { SizeConverter } from "@/shared/utils/size-converter.utils";
import { CollectionCard } from "@/web/components/custom/collection-card";
import { formatMegabytes } from "@/web/components/custom/resource-inputs.utils";
import { Button } from "@/web/components/ui/button";
import { ListRow, ListRowGroup } from "@/web/components/ui/list-row";
import { Progress } from "@/web/components/ui/progress";
import { StatusBadge } from "@/web/components/ui/status-badge";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/web/components/ui/tooltip";
import { useApiMutation, useApiQuery } from "@/web/lib/api/use-api";
import { mutationResult } from "@/web/lib/api/use-api-form";
import { useConfirmDialog } from "@/web/lib/states/zustand.states";
import { Actions } from "@/web/lib/utils/actions.utils";
import { Toast } from "@/web/lib/utils/toast.utils";
import { usageTone } from "@/web/lib/utils/usage-tone.utils";
import { useFileGuardedSave } from "../managed-by-file";
import { DeleteVolumeDialog } from "./delete-volume-dialog";
import { MoveVolumeDialog } from "./move-volume-dialog";
import { RestorePointsDialog } from "./restore-points-dialog";
import { ReturnedCopies } from "./returned-copies";
import SharedStorageEditDialog from "./shared-storage-edit-overlay";
import DialogEditDialog from "./storage-edit-overlay";
import { usePreparedDownload } from "./use-prepared-download";

type AppVolumeWithCapacity = AppVolume & {
    usedBytes?: number;
    capacityBytes?: number;
    usedPercentage?: number;
};

export default function StorageList({ app, readonly }: { app: AppExtendedModel; readonly: boolean }) {
    const guarded = useFileGuardedSave(app.id);
    const [isLoading, setIsLoading] = React.useState(false);
    const usage = useVolumeUsage(app.id);
    // The rows follow the App's Volumes at once; usage joins them when the Compute reports it.
    const volumesWithStorage = app.appVolumes.map((volume) =>
        withUsage(volume as AppVolume, usage.get(volume.sharedVolumeId || volume.id)),
    );

    const openDialog = useConfirmDialog((state) => state.openConfirmDialog);
    const [deleting, setDeleting] = React.useState<AppVolume>();
    const remove = useApiMutation(appContracts.deleteVolume, { problems: "caller" });

    const asyncDeleteVolume = async (volumeId: string, withoutLastBackup: boolean) => {
        setIsLoading(true);
        try {
            await guarded(["appVolumes"], () =>
                Toast.fromAction(() =>
                    mutationResult(
                        () =>
                            remove.mutateAsync({
                                params: { volumeId },
                                query: { withoutLastBackup: withoutLastBackup ? "true" : "false" },
                            }),
                        volumeDeleted,
                    ),
                ),
            );
        } finally {
            setIsLoading(false);
        }
    };

    const askToRemove = async (volume: AppVolume) => {
        if (!volume.sharedVolumeId) return setDeleting(volume);
        const confirmed = await openDialog({
            title: `Detach ${volume.containerMountPath}?`,
            description: "It detaches on the next deploy. Its data stays with the original Volume.",
            okButton: "Detach Volume",
        });
        if (confirmed) await asyncDeleteVolume(volume.id, false);
    };

    return (
        <div className="space-y-4">
            <CollectionCard
                title="Volumes"
                description={null}
                empty="No Volumes. Files are lost on restart."
                count={app.appVolumes.length}
                action={
                    !readonly && (
                        <div className="flex items-center gap-1">
                            <SharedStorageEditDialog app={app}>
                                <Button variant="ghost" size="sm">
                                    Attach Volume
                                </Button>
                            </SharedStorageEditDialog>
                            <DialogEditDialog app={app}>
                                <Button variant="outline" size="sm">
                                    <Plus /> Add Volume
                                </Button>
                            </DialogEditDialog>
                        </div>
                    )
                }
            >
                <ListRowGroup role="list" className="@container">
                    {volumesWithStorage.map((volume) => (
                        <VolumeRow key={volume.containerMountPath} volume={volume}>
                            <VolumeActions
                                app={app}
                                volume={volume}
                                readonly={readonly}
                                isLoading={isLoading}
                                onDelete={Actions.handler(() => askToRemove(volume))}
                            />
                        </VolumeRow>
                    ))}
                </ListRowGroup>
            </CollectionCard>
            <ReturnedCopies appId={app.id} />
            {deleting && (
                <DeleteVolumeDialog
                    volume={deleting}
                    onClose={() => setDeleting(undefined)}
                    onDelete={Actions.handler((withoutLastBackup: boolean) =>
                        asyncDeleteVolume(deleting.id, withoutLastBackup),
                    )}
                />
            )}
        </div>
    );
}

/** Bytes used per Volume, by the Volume it mounts; a new Volume has none until its App deploys. */
function useVolumeUsage(appId: string) {
    const { data } = useApiQuery(appContracts.getAppVolumeUsage, { params: { appId } });
    return new Map((data ?? []).map(({ volumeId, usedBytes }) => [volumeId, usedBytes]));
}

function withUsage(volume: AppVolume, usedBytes: number | undefined): AppVolumeWithCapacity {
    if (usedBytes === undefined) return volume;
    const capacityBytes = SizeConverter.fromMegabytesToBytes(Math.max(volume.size, volume.imageSize ?? 0));
    return { ...volume, usedBytes, capacityBytes, usedPercentage: Math.round((usedBytes / capacityBytes) * 100) };
}

/** A restore that needs more room than the Volume has leaves it larger than its size. */
function sizeLabel({ size, imageSize }: AppVolume) {
    if (!imageSize || imageSize <= size) return formatMegabytes(size);
    return `${formatMegabytes(imageSize)}, enlarged from ${formatMegabytes(size)} by a restore`;
}

/** One Volume: its path and sharing on top, size, type and who mounts it underneath, usage and actions on the right. */
function VolumeRow({ volume, children }: { volume: AppVolumeWithCapacity; children: React.ReactNode }) {
    return (
        <ListRow role="listitem" density="comfortable" className="flex-wrap gap-4">
            <span className="flex size-8 shrink-0 items-center justify-center rounded-md border bg-surface-hover text-muted-foreground">
                <Disk className="size-4" aria-hidden="true" />
            </span>
            <div className="min-w-48 flex-1 space-y-1">
                <div className="flex min-w-0 flex-wrap items-center gap-2">
                    <span className="truncate font-mono text-label-14">{volume.containerMountPath}</span>
                    <VolumeSharing volume={volume} />
                    {!volume.sharedAccess && (
                        <Tooltip delayDuration={200}>
                            <TooltipTrigger asChild>
                                <StatusBadge tone="warning" size="sm">
                                    Brief downtime on deploy
                                </StatusBadge>
                            </TooltipTrigger>
                            <TooltipContent>
                                <p>One replica mounts it, so the App stops before its new version starts.</p>
                            </TooltipContent>
                        </Tooltip>
                    )}
                    <VolumeState volume={volume} />
                    <VolumeDeletionState volume={volume} />
                </div>
                <p className="truncate text-copy-13 text-muted-foreground">
                    {sizeLabel(volume)} ·{" "}
                    {volume.usedPercentage !== undefined && <span className="@3xl:hidden">{usedWords(volume)} · </span>}
                    {mountedByLabel(volume)}
                </p>
            </div>
            <VolumeUsage volume={volume} />
            {children}
        </ListRow>
    );
}

function usedWords({ usedBytes, usedPercentage }: AppVolumeWithCapacity) {
    return `${SizeConverter.convertBytesToReadableSize(required(usedBytes))} used (${usedPercentage}%)`;
}

/** In a narrow panel the row's second line says it instead. */
function VolumeUsage({ volume }: { volume: AppVolumeWithCapacity }) {
    if (volume.usedPercentage === undefined) return null;
    return (
        <div className="hidden w-36 shrink-0 space-y-2 @3xl:block">
            <Progress value={volume.usedPercentage} tone={usageTone(volume.usedPercentage)} />
            <p className="whitespace-nowrap text-label-12 tabular-nums text-muted-foreground">{usedWords(volume)}</p>
        </div>
    );
}

/**
 * A Volume whose image is being made or grown on its Server, or could not be: an attached one shows none. A move that
 * waits says why on the first line of `stateError`, the Agent's own words on the next.
 */
function VolumeState({ volume }: { volume: AppVolumeWithCapacity }) {
    if (volume.sharedVolumeId) return null;
    if (volume.movingSince)
        return (
            <Tooltip delayDuration={200}>
                <TooltipTrigger asChild>
                    <StatusBadge tone="info" size="sm" busy>
                        Moving
                    </StatusBadge>
                </TooltipTrigger>
                <TooltipContent>
                    <p className="max-w-[350px]">
                        {volume.stateError?.split("\n")[0] ??
                            "Its files are being copied to another Server. Its Apps start there once the copy matched."}
                    </p>
                </TooltipContent>
            </Tooltip>
        );
    if (volume.state === "CREATING" || volume.state === "RESIZING")
        return (
            <StatusBadge tone="info" size="sm" busy>
                {volume.state === "CREATING" ? "Creating" : "Growing"}
            </StatusBadge>
        );
    const problem = volume.state === "FAILED" ? "Not created" : volume.stateError ? "Not grown" : undefined;
    if (!problem) return null;
    return (
        <Tooltip delayDuration={200}>
            <TooltipTrigger asChild>
                <StatusBadge tone="destructive" size="sm">
                    {problem}
                </StatusBadge>
            </TooltipTrigger>
            <TooltipContent>
                <p className="max-w-[350px]">{volume.stateError} Deploy the App to try again.</p>
            </TooltipContent>
        </Tooltip>
    );
}

/** A Volume waiting for its last Backup before it goes, or kept because that Backup failed. */
function VolumeDeletionState({ volume }: { volume: AppVolumeWithCapacity }) {
    if (volume.deletionRequestedAt)
        return (
            <StatusBadge tone="info" size="sm" busy>
                Taking a last Backup
            </StatusBadge>
        );
    if (!volume.deletionError) return null;
    return (
        <Tooltip delayDuration={200}>
            <TooltipTrigger asChild>
                <StatusBadge tone="destructive" size="sm">
                    Not deleted
                </StatusBadge>
            </TooltipTrigger>
            <TooltipContent>
                <p className="max-w-[350px]">{volume.deletionError}</p>
            </TooltipContent>
        </Tooltip>
    );
}

function VolumeSharing({ volume }: { volume: AppVolumeWithCapacity }) {
    if (!volume.shareWithOtherApps && !volume.sharedVolumeId) return null;
    const shared = !!volume.sharedVolumeId;
    return (
        <Tooltip delayDuration={200}>
            <TooltipTrigger asChild>
                <StatusBadge tone={shared ? "info" : "neutral"} size="sm" icon={<Share2 />}>
                    {shared ? "Attached" : "Shareable"}
                </StatusBadge>
            </TooltipTrigger>
            <TooltipContent>
                <p>{shared ? "Attached from another App" : "Other Apps in this Environment can attach it"}</p>
            </TooltipContent>
        </Tooltip>
    );
}

/** Download a Volume's files, open its restore points, move it to another Server, edit it, and delete or detach it. */
function VolumeActions({
    app,
    volume,
    readonly,
    isLoading,
    onDelete,
}: {
    app: AppExtendedModel;
    volume: AppVolumeWithCapacity;
    /** People who can only read the App download. */
    readonly: boolean;
    isLoading: boolean;
    onDelete: () => void;
}) {
    return (
        <div className="ml-auto flex shrink-0 items-center">
            {!volume.sharedVolumeId && <DownloadVolume volume={volume} disabled={isLoading} />}
            {!volume.sharedVolumeId && (
                <RestorePointsDialog volume={volume} readonly={readonly}>
                    <Button
                        variant="ghost"
                        size="icon"
                        aria-label={`Restore points of ${volume.containerMountPath}`}
                        disabled={isLoading}
                    >
                        <HistoryIcon />
                    </Button>
                </RestorePointsDialog>
            )}
            {!readonly && !volume.sharedVolumeId && (
                <MoveVolumeDialog volume={volume}>
                    <Button
                        variant="ghost"
                        size="icon"
                        aria-label={`Move ${volume.containerMountPath}`}
                        disabled={isLoading || !!volume.movingSince}
                    >
                        <MoveIcon />
                    </Button>
                </MoveVolumeDialog>
            )}
            {!readonly && (
                <>
                    {volume.sharedVolumeId ? (
                        <Tooltip delayDuration={200}>
                            <TooltipTrigger asChild>
                                <Button
                                    variant="ghost"
                                    size="icon"
                                    aria-label={`Edit ${volume.containerMountPath}`}
                                    disabled={true}
                                >
                                    <EditIcon />
                                </Button>
                            </TooltipTrigger>
                            <TooltipContent>
                                <p>Attached Volumes keep the original's settings</p>
                            </TooltipContent>
                        </Tooltip>
                    ) : (
                        <DialogEditDialog app={app} volume={volume}>
                            <Button
                                variant="ghost"
                                size="icon"
                                aria-label={`Edit ${volume.containerMountPath}`}
                                disabled={isLoading}
                            >
                                <EditIcon />
                            </Button>
                        </DialogEditDialog>
                    )}
                    <Tooltip delayDuration={200}>
                        <TooltipTrigger asChild>
                            <Button
                                variant="ghost"
                                size="icon"
                                aria-label={`${volume.sharedVolumeId ? "Detach" : "Delete"} ${volume.containerMountPath}`}
                                onClick={onDelete}
                                disabled={isLoading || !!volume.deletionRequestedAt}
                            >
                                {volume.sharedVolumeId ? <Unlink /> : <TrashIcon />}
                            </Button>
                        </TooltipTrigger>
                        <TooltipContent>
                            <p>{volume.sharedVolumeId ? "Detach" : "Delete"}</p>
                        </TooltipContent>
                    </Tooltip>
                </>
            )}
        </div>
    );
}

function DownloadVolume({ volume, disabled }: { volume: AppVolumeWithCapacity; disabled: boolean }) {
    const download = useApiMutation(appContracts.downloadVolumeData, { problems: "caller" });
    const { prepare, preparing, received, href } = usePreparedDownload(
        () => download.mutateAsync({ params: { volumeId: volume.id } }),
        "Preparing download…",
    );
    if (href)
        return (
            <Button asChild size="sm" className="mr-1">
                <a
                    href={href}
                    target="_blank"
                    rel="noreferrer"
                    aria-label={`Save file of ${volume.containerMountPath}`}
                >
                    <Download /> Save file
                </a>
            </Button>
        );
    return (
        <Tooltip delayDuration={200}>
            <TooltipTrigger asChild>
                <Button
                    variant="ghost"
                    size={received && preparing ? "sm" : "icon"}
                    aria-label={
                        preparing ? `Preparing ${volume.containerMountPath}…` : `Download ${volume.containerMountPath}`
                    }
                    onClick={prepare}
                    disabled={disabled || preparing}
                >
                    {preparing ? <Loader className="animate-spin" /> : <Download />}
                    {preparing && received}
                </Button>
            </TooltipTrigger>
            <TooltipContent>
                <p>Download</p>
            </TooltipContent>
        </Tooltip>
    );
}

const volumeDeleted = ({ detached, deleted }: { detached: boolean; deleted: boolean }) => {
    if (detached) return "Volume detached";
    return deleted ? "Volume deleted" : "Taking a last Backup. The Volume is deleted once it ends.";
};

function mountedByLabel(volume: Pick<AppVolume, "sharedAccess">) {
    return volume.sharedAccess ? "All replicas" : "One replica";
}

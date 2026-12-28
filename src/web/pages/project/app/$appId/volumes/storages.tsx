import type { AppVolume } from "@prisma/client";
import {
    IconDatabaseFilled as Disk,
    IconDownloadFilled as Download,
    IconPencilFilled as EditIcon,
    IconHistory as HistoryIcon,
    IconArrowsExchange as MoveIcon,
    IconCirclePlusFilled as Plus,
    IconShare3Filled as Share2,
    IconTrashFilled as TrashIcon,
    IconCircleXFilled as Unlink,
} from "@tabler/icons-react";
import React from "react";
import type { OutputOf } from "@/shared/api/client";
import { appContracts } from "@/shared/contracts/app";
import { BYTES_PER_MEGABYTE, formatBytes, formatMegabytes, formatPercent } from "@/shared/format/number";
import { splitDetail } from "@/shared/model/alert.model";
import type { AppExtendedModel } from "@/shared/model/app-extended.model";
import { required } from "@/shared/utils/required.utils";
import { CollectionCard } from "@/web/components/custom/collection-card";
import { TechnicalDetails } from "@/web/components/custom/technical-details";
import { Button } from "@/web/components/ui/button";
import { ListRow, ListRowGroup } from "@/web/components/ui/list-row";
import { Loader } from "@/web/components/ui/loader";
import { Popover, PopoverContent, PopoverTrigger } from "@/web/components/ui/popover";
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
import { MoveVolumeDialog } from "./move-volume-dialog";
import { MoveWords } from "./move-volume-progress";
import { RestorePointsDialog } from "./restore-points-dialog";
import { ReturnedCopies } from "./returned-copies";
import SharedStorageEditDialog from "./shared-storage-edit-overlay";
import DialogEditDialog from "./storage-edit-overlay";
import { usePreparedDownload } from "./use-prepared-download";

type AppVolumeWithCapacity = AppVolume & {
    usedBytes?: number;
    capacityBytes?: number;
    usedPercentage?: number;
    /** A database's Volume: how much is its data, and how much its engine's own logs. */
    space?: DatabaseSpace;
};
type DatabaseSpace = NonNullable<OutputOf<typeof appContracts.getDatabaseSpace>>;

export default function StorageList({ app, readonly }: { app: AppExtendedModel; readonly: boolean }) {
    const guarded = useFileGuardedSave(app.id);
    const [isLoading, setIsLoading] = React.useState(false);
    const usage = useVolumeUsage(app.id);
    const { data: space } = useApiQuery(
        appContracts.getDatabaseSpace,
        { params: { appId: app.id } },
        { enabled: app.appType !== "APP" },
    );
    // The rows follow the App's Volumes at once; usage joins them when the Compute reports it.
    const volumesWithStorage = app.appVolumes.map((volume) => ({
        ...withUsage(volume as AppVolume, usage.get(volume.sharedVolumeId || volume.id)),
        space: space?.volumeId === volume.id ? space : undefined,
    }));

    const openDialog = useConfirmDialog((state) => state.openConfirmDialog);
    const openInputDialog = useConfirmDialog((state) => state.openInputDialog);
    const remove = useApiMutation(appContracts.deleteVolume, { problems: "caller" });

    const confirmRemoval = (volume: AppVolume) => {
        if (volume.sharedVolumeId)
            return openDialog({
                title: `Detach ${volume.containerMountPath}?`,
                description: "It detaches on the next deploy. Its data stays with the original Volume.",
                okButton: "Detach Volume",
            });
        // A Volume holds data, so deleting one asks for its path.
        return openInputDialog({
            title: `Delete ${volume.containerMountPath}?`,
            description:
                "Its Backup schedules and their Backups are deleted now, and its data on the next deploy. This can't be undone.",
            okButton: "Delete Volume",
            destructive: true,
            fieldName: `Enter ${volume.containerMountPath} to confirm`,
            placeholder: volume.containerMountPath,
            confirmationValue: volume.containerMountPath,
        }).then((typed) => typed === volume.containerMountPath);
    };

    const asyncDeleteVolume = async (volume: AppVolume) => {
        try {
            if (!(await confirmRemoval(volume))) return;
            setIsLoading(true);
            await guarded(["appVolumes"], () =>
                Toast.fromAction(() =>
                    mutationResult(
                        () => remove.mutateAsync({ params: { volumeId: volume.id } }),
                        ({ detached }) => (detached ? "Volume detached" : "Volume deleted"),
                    ),
                ),
            );
        } finally {
            setIsLoading(false);
        }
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
                                onDelete={Actions.handler(() => asyncDeleteVolume(volume))}
                            />
                        </VolumeRow>
                    ))}
                </ListRowGroup>
            </CollectionCard>
            <ReturnedCopies appId={app.id} />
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
    const capacityBytes = Math.max(volume.size, volume.imageSize ?? 0) * BYTES_PER_MEGABYTE;
    return { ...volume, usedBytes, capacityBytes, usedPercentage: (usedBytes / capacityBytes) * 100 };
}

/** One that grew, by itself or for a restore, is larger than the size it was given. */
function sizeLabel({ size, maxSize, imageSize, sharedVolumeId }: AppVolume) {
    const current = Math.max(size, imageSize ?? 0);
    const grows = !sharedVolumeId && maxSize > current;
    return grows ? `${formatMegabytes(current)}, grows to ${formatMegabytes(maxSize)}` : formatMegabytes(current);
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
                </div>
                <p className="truncate text-copy-13 text-muted-foreground">
                    {sizeLabel(volume)} ·{" "}
                    {volume.usedPercentage !== undefined && <span className="@3xl:hidden">{usedWords(volume)} · </span>}
                    {mountedByLabel(volume)}
                </p>
                <VolumeSpace volume={volume} />
            </div>
            <VolumeUsage volume={volume} />
            {children}
        </ListRow>
    );
}

function usedWords({ usedBytes, usedPercentage }: AppVolumeWithCapacity) {
    return `${formatBytes(required(usedBytes))} used (${formatPercent(required(usedPercentage))})`;
}

/** The rest is the engine's settings and what the file system needs for itself. */
function VolumeSpace({ volume: { space, usedBytes } }: { volume: AppVolumeWithCapacity }) {
    if (!space) return null;
    const { dataBytes, logBytes } = space;
    const other = Math.max(0, (usedBytes ?? 0) - dataBytes - logBytes);
    const parts = [`Data ${formatBytes(dataBytes)}`, `database logs ${formatBytes(logBytes)}`];
    if (other > 0) parts.push(`other ${formatBytes(other)}`);
    return <p className="truncate text-copy-13 text-muted-foreground tabular-nums">{parts.join(" · ")}</p>;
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
                        {volume.stateError?.split("\n")[0] ?? <MoveWords volumeId={volume.id} />}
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
    return <VolumeProblem problem={problem} detail={volume.stateError ?? ""} />;
}

/** Why its Server could not make or grow the Volume: the plain sentence, and the Server's own words folded below. */
function VolumeProblem({ problem, detail }: { problem: string; detail: string }) {
    const { summary, technical } = splitDetail(detail);
    return (
        <Popover>
            <PopoverTrigger
                aria-label={`${problem}: why`}
                className="rounded-chip outline-none focus-visible:focus-ring"
            >
                <StatusBadge tone="destructive" size="sm">
                    {problem}
                </StatusBadge>
            </PopoverTrigger>
            <PopoverContent className="w-80 space-y-2">
                <p className="text-copy-14">
                    {summary || "Its Server couldn't finish this Volume. Deploy the App to try again."}
                </p>
                {technical && <TechnicalDetails>{technical}</TechnicalDetails>}
            </PopoverContent>
        </Popover>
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
                <MoveVolumeDialog volumeId={volume.id} name={volume.containerMountPath}>
                    <Button
                        variant="ghost"
                        size="icon"
                        aria-label={`Move ${volume.containerMountPath}`}
                        disabled={isLoading}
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
                                disabled={isLoading}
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
                    {preparing ? <Loader /> : <Download />}
                    {preparing && received}
                </Button>
            </TooltipTrigger>
            <TooltipContent>
                <p>Download</p>
            </TooltipContent>
        </Tooltip>
    );
}

function mountedByLabel(volume: Pick<AppVolume, "sharedAccess">) {
    return volume.sharedAccess ? "All replicas" : "One replica";
}

import { IconDownloadFilled as Download } from "@tabler/icons-react";
import { appContracts } from "@/shared/contracts/app";
import type { ReturnedVolumeModel } from "@/shared/model/server-loss.model";
import { SizeConverter } from "@/shared/utils/size-converter.utils";
import { CollectionCard } from "@/web/components/custom/collection-card";
import { CopyButton } from "@/web/components/custom/copy-button";
import { RelativeTime } from "@/web/components/custom/relative-time";
import { Button } from "@/web/components/ui/button";
import { ListRow, ListRowGroup } from "@/web/components/ui/list-row";
import { StatusBadge } from "@/web/components/ui/status-badge";
import { useApiMutation, useApiQuery } from "@/web/lib/api/use-api";
import { useDateFormat } from "@/web/lib/hooks/use-date-format";
import { usePreparedDownload } from "./use-prepared-download";

/**
 * The copies of the App's Volumes kept apart on a Server after they were restored on another one. A copy
 * holds what was written there after its Backup, if the Server kept running; once its Server is back it is offered for
 * download for 7 days, as its gzipped image with the image's SHA-256, and never mounted. Nothing shows without one.
 */
export function ReturnedCopies({ appId }: { appId: string }) {
    const { data: copies } = useApiQuery(appContracts.listReturnedVolumes, { params: { appId } });
    if (!copies || copies.length === 0) return null;
    return (
        <CollectionCard
            title="Copies kept apart"
            description="Left on a Server when its Volumes were restored on another one. Each holds what was written there after its Backup, never merged; download it to recover those writes."
            empty={null}
            count={copies.length}
        >
            <ListRowGroup role="list">
                {copies.map((copy) => (
                    <ReturnedCopy key={copy.handle} copy={copy} />
                ))}
            </ListRowGroup>
        </CollectionCard>
    );
}

function ReturnedCopy({ copy }: { copy: ReturnedVolumeModel }) {
    const { formatDateTime } = useDateFormat();
    const download = useApiMutation(appContracts.downloadReturnedVolume, { problems: "caller" });
    const { prepare, preparing, received, href } = usePreparedDownload(
        () => download.mutateAsync({ params: { handle: copy.handle } }),
        "Reading the copy from its Server…",
    );
    return (
        <ListRow role="listitem" density="comfortable" className="gap-4">
            <div className="min-w-0 flex-1 space-y-1">
                <div className="flex min-w-0 items-center gap-2">
                    <span className="truncate font-mono text-label-14">{copy.mountPath}</span>
                    <StatusBadge tone={copy.returnedAt ? "neutral" : "warning"} size="sm">
                        {copy.returnedAt ? "On its Server" : "Server away"}
                    </StatusBadge>
                </div>
                <p className="text-copy-13 text-muted-foreground">
                    On {copy.serverName} · {SizeConverter.convertBytesToReadableSize(copy.sizeBytes)} · set apart{" "}
                    <RelativeTime at={copy.createdAt} />
                    {copy.expiresAt && ` · deleted ${formatDateTime(copy.expiresAt)}`}
                </p>
                {copy.sha256 && (
                    <p className="flex min-w-0 items-center gap-1 text-copy-13 text-muted-foreground">
                        <span className="truncate font-mono">SHA-256 {copy.sha256}</span>
                        <CopyButton value={copy.sha256} label="Copy the image's SHA-256" />
                    </p>
                )}
            </div>
            {copy.returnedAt && href && (
                <Button asChild size="sm">
                    <a href={href} target="_blank" rel="noreferrer">
                        <Download /> Save file
                    </a>
                </Button>
            )}
            {copy.returnedAt && !href && (
                <Button variant="outline" size="sm" disabled={preparing} onClick={prepare}>
                    <Download /> {preparing ? `Preparing…${received ? ` ${received}` : ""}` : "Download"}
                </Button>
            )}
        </ListRow>
    );
}

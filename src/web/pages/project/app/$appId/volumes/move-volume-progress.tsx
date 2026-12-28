import { toast } from "sonner";
import { appContracts } from "@/shared/contracts/app";
import type { VolumeMove } from "@/shared/contracts/app/app-storage";
import { formatBytes, formatPercent } from "@/shared/format/number";
import { Button } from "@/web/components/ui/button";
import { DialogBody, DialogFooter } from "@/web/components/ui/dialog";
import { Progress } from "@/web/components/ui/progress";
import { useApiMutation, useApiQuery } from "@/web/lib/api/use-api";
import { useDateFormat } from "@/web/lib/hooks/use-date-format";

/** What the move under way does, and what its Apps do meanwhile. */
function phaseWords({ phase, live, targetName }: VolumeMove) {
    if (phase === "STOPPING") return "Its Apps are stopping, to copy the last changes.";
    if (phase === "FINISHING")
        return live
            ? `Copying the last changes. Its Apps start on ${targetName} right after.`
            : `Copying to ${targetName} while its Apps are stopped. They start there right after.`;
    return `Copying to ${targetName}. Its Apps keep running, and stop briefly at the end for the last changes.`;
}

/** What the move under way does, for a tooltip that opens beside a Volume. */
export function MoveWords({ volumeId }: { volumeId: string }) {
    const { data } = useApiQuery(appContracts.getVolumeMoveOptions, { params: { volumeId } });
    return <>{data?.move ? phaseWords(data.move) : "It is being copied to another Server."}</>;
}

/** A move under way, or one that waits for its time, each with Cancel: until it ends the Volume is where it was. */
export function MoveVolumeProgress({
    volumeId,
    move,
    onClose,
}: {
    volumeId: string;
    move: VolumeMove;
    onClose: () => void;
}) {
    const cancel = useApiMutation(appContracts.cancelVolumeMove, {
        onSuccess: () => {
            toast.success("Move cancelled", { description: "Everything stays where it was." });
            onClose();
        },
    });
    return (
        <>
            <DialogBody className="space-y-4 text-copy-14">
                {move.phase === "SCHEDULED" ? <Scheduled move={move} /> : <UnderWay move={move} />}
            </DialogBody>
            <DialogFooter>
                <Button
                    type="button"
                    variant="outline"
                    disabled={cancel.isPending}
                    onClick={() => cancel.mutate({ params: { volumeId } })}
                >
                    Cancel move
                </Button>
                <Button type="button" onClick={onClose}>
                    Close
                </Button>
            </DialogFooter>
        </>
    );
}

function Scheduled({ move }: { move: VolumeMove }) {
    const { formatDateTime } = useDateFormat();
    return (
        <p>
            Moves to {move.targetName} at {formatDateTime(move.startsAt)}.
        </p>
    );
}

function UnderWay({ move }: { move: VolumeMove }) {
    const { copiedBytes, totalBytes } = move;
    // The first pass ends at 100%; a check of the copy and the changes since follow.
    const percent = totalBytes > 0 ? (copiedBytes / totalBytes) * 100 : 0;
    return (
        <>
            <p>{phaseWords(move)}</p>
            {totalBytes > 0 && (
                <div className="space-y-2">
                    <Progress value={percent} tone="info" aria-label="Copied" />
                    <p className="text-copy-13 tabular-nums text-muted-foreground">
                        {percent >= 100
                            ? "Checking the copy, and copying what changed since."
                            : `${formatBytes(copiedBytes)} of ${formatBytes(totalBytes)} copied (${formatPercent(percent)})`}
                    </p>
                </div>
            )}
        </>
    );
}

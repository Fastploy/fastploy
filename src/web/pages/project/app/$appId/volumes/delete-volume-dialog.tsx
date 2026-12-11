import type { AppVolume } from "@prisma/client";
import { useState } from "react";
import { appContracts } from "@/shared/contracts/app";
import type { VolumeRemoval } from "@/shared/contracts/app/app-storage";
import { ConfirmByName } from "@/web/components/custom/confirm-by-name";
import { Button } from "@/web/components/ui/button";
import { Checkbox } from "@/web/components/ui/checkbox";
import {
    Dialog,
    DialogBody,
    DialogContent,
    DialogDescription,
    DialogFooter,
    DialogHeader,
    DialogTitle,
} from "@/web/components/ui/dialog";
import { Label } from "@/web/components/ui/label";
import { presentFailure } from "@/web/lib/api/problem-ui";
import { useApiQuery } from "@/web/lib/api/use-api";
import { useDateFormat } from "@/web/lib/hooks/use-date-format";

type DeletedVolume = Pick<AppVolume, "id" | "containerMountPath" | "deletionError">;

/** A Volume holds data, so deleting one says what stays of it and until when, and asks for its path. */
export function DeleteVolumeDialog({
    volume,
    onClose,
    onDelete,
}: {
    volume: DeletedVolume;
    onClose: () => void;
    onDelete: (withoutLastBackup: boolean) => void;
}) {
    const [typed, setTyped] = useState("");
    const [skipped, setSkipped] = useState(false);
    const { formatDate } = useDateFormat();
    const plan = useApiQuery(appContracts.getVolumeRemoval, { params: { volumeId: volume.id } });
    // Offered only once a last Backup failed, as for an App or a Project.
    const offersSkip = Boolean(volume.deletionError && plan.data?.takesLastBackup);
    const path = volume.containerMountPath;
    return (
        <Dialog open onOpenChange={(open) => !open && onClose()}>
            <DialogContent>
                <DialogHeader>
                    <DialogTitle>{`Delete ${path}?`}</DialogTitle>
                    <DialogDescription>
                        {plan.error
                            ? presentFailure(plan.error).summary
                            : plan.data
                              ? removalWords(plan.data, skipped, formatDate)
                              : "Checking its Backups…"}
                    </DialogDescription>
                </DialogHeader>
                <form
                    className="contents"
                    onSubmit={(event) => {
                        event.preventDefault();
                        onDelete(skipped);
                        onClose();
                    }}
                >
                    <DialogBody className="space-y-6">
                        {offersSkip && (
                            <div className="space-y-2">
                                <p className="wrap-anywhere text-copy-13 text-danger">{volume.deletionError}</p>
                                <div className="flex items-center gap-2">
                                    <Checkbox
                                        id="without-last-backup"
                                        checked={skipped}
                                        onCheckedChange={(checked) => setSkipped(checked === true)}
                                    />
                                    <Label htmlFor="without-last-backup">Delete without a last Backup</Label>
                                </div>
                            </div>
                        )}
                        <ConfirmByName id="volume-confirmation" name={path} value={typed} onChange={setTyped} />
                    </DialogBody>
                    <DialogFooter>
                        <Button type="button" variant="outline" onClick={onClose}>
                            Cancel
                        </Button>
                        <Button type="submit" variant="destructive" disabled={!plan.data || typed !== path}>
                            Delete Volume
                        </Button>
                    </DialogFooter>
                </form>
            </DialogContent>
        </Dialog>
    );
}

/** What goes, what stays and until when. */
function removalWords(
    { takesLastBackup, backups, keptUntil }: VolumeRemoval,
    skipped: boolean,
    formatDate: (date: Date) => string,
) {
    const last = takesLastBackup && !skipped;
    const goes = `${last ? "Fastploy takes a last Backup first. Then its" : "Its"} data and restore points are deleted on the next deploy.`;
    if (!last && backups === 0) return `${goes} It has no Backups, so this can't be undone.`;
    const lost = last ? "" : " Whatever it stored since its latest Backup is gone for good.";
    return `${goes}${lost} Its Backups stay restorable on the Backups page until ${formatDate(keptUntil)}.`;
}

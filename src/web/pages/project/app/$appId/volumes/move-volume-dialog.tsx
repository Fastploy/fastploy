import { zodResolver } from "@hookform/resolvers/zod";
import type { AppVolume } from "@prisma/client";
import React from "react";
import { useForm } from "react-hook-form";
import { toast } from "sonner";
import { appContracts } from "@/shared/contracts/app";
import type { VolumeMoveOptions } from "@/shared/contracts/app/app-storage";
import { type ServerTargetValues, serverTargetFormZodModel } from "@/shared/model/server-target-edit.model";
import { ActionFormDialog } from "@/web/components/custom/action-form-dialog";
import { DialogFormFooter } from "@/web/components/custom/dialog-form-footer";
import { ErrorBlock } from "@/web/components/custom/error-block";
import { ServerTargetField } from "@/web/components/custom/server-target-field";
import { Alert, AlertDescription } from "@/web/components/ui/alert";
import { Button } from "@/web/components/ui/button";
import { DialogBody, DialogFooter } from "@/web/components/ui/dialog";
import { SkeletonRows } from "@/web/components/ui/skeleton";
import { presentFailure } from "@/web/lib/api/problem-ui";
import { useApiQuery } from "@/web/lib/api/use-api";
import { useApiForm } from "@/web/lib/api/use-api-form";

/**
 * Moves a Volume to another Server of its Compute. It moves with every Volume its Apps keep or attach,
 * since an App runs where its Volumes are; the Apps stop while the files are copied, and start on the new Server once
 * the copy matched. A move that fails leaves everything where it was.
 */
export function MoveVolumeDialog({
    volume,
    children,
}: {
    volume: Pick<AppVolume, "id" | "containerMountPath">;
    children: React.ReactNode;
}) {
    const [open, setOpen] = React.useState(false);
    const form = useForm<ServerTargetValues>({
        resolver: zodResolver(serverTargetFormZodModel),
        defaultValues: { serverId: "" },
    });
    const move = useApiForm(appContracts.moveVolume, {
        form,
        input: (body) => ({ params: { volumeId: volume.id }, body }),
        onSuccess: () => {
            toast.success("Volume moving", { description: "Its Apps start on the new Server once it moved." });
            setOpen(false);
        },
    });
    const close = () => setOpen(false);
    return (
        <ActionFormDialog
            open={open}
            onOpenChange={(next) => {
                setOpen(next);
                if (!next) form.reset();
            }}
            size="md"
            form={form}
            mutation={move}
            className="contents"
            trigger={children}
            title={`Move ${volume.containerMountPath}`}
            description="Its files are copied to the other Server while its Apps are stopped. If anything goes wrong, the Volume stays where it is and the Apps start again."
        >
            {open && <MoveVolumeBody volumeId={volume.id} form={form} onClose={close} />}
        </ActionFormDialog>
    );
}

/**
 * Mounted only while the dialog is open. Each opening waits for the Servers as they are now, and shows a failed read
 * instead of an earlier answer.
 */
function MoveVolumeBody({
    volumeId,
    form,
    onClose,
}: {
    volumeId: string;
    form: ReturnType<typeof useForm<ServerTargetValues>>;
    onClose: () => void;
}) {
    const {
        data: options,
        error,
        isFetchedAfterMount,
        refetch,
    } = useApiQuery(appContracts.getVolumeMoveOptions, { params: { volumeId } }, { refetchOnMount: "always" });
    if (error)
        return (
            <>
                <DialogBody>
                    <ErrorBlock presentation={presentFailure(error)} onRetry={refetch} />
                </DialogBody>
                <CloseFooter onClose={onClose} />
            </>
        );
    if (!options || !isFetchedAfterMount)
        return (
            <DialogBody>
                <SkeletonRows label="Loading the Servers" />
            </DialogBody>
        );
    const able = options.targets.filter(({ refusal }) => !refusal);
    const refusal = options.refusal ?? (able.length === 0 ? noServer(options) : null);
    return (
        <>
            <DialogBody className="space-y-4">
                <MovePlan options={options} />
                {refusal ? (
                    <Alert variant="warning">
                        <AlertDescription>{refusal}</AlertDescription>
                    </Alert>
                ) : (
                    <ServerTargetField control={form.control} label="Move to" targets={able} />
                )}
                <UnavailableServers options={options} />
            </DialogBody>
            {refusal ? (
                <CloseFooter onClose={onClose} />
            ) : (
                <DialogFormFooter onCancel={onClose} submitLabel="Move Volume" />
            )}
        </>
    );
}

/** What moves together and what stops while it moves. */
function MovePlan({ options }: { options: VolumeMoveOptions }) {
    return (
        <div className="space-y-3 text-copy-14">
            {options.serverName && (
                <p>
                    On <span className="text-foreground">{options.serverName}</span> now.
                </p>
            )}
            {options.volumes.length > 1 && (
                <div className="space-y-1">
                    <p className="text-muted-foreground">These Volumes move together, as their Apps use them all:</p>
                    <ul className="list-disc space-y-1 pl-6">
                        {options.volumes.map(({ id, containerMountPath, appName }) => (
                            <li key={id}>
                                <span className="font-mono">{containerMountPath}</span> of {appName}
                            </li>
                        ))}
                    </ul>
                </div>
            )}
            <div className="space-y-1">
                <p className="text-muted-foreground">
                    {options.apps.length === 1 ? "This App stops" : "These Apps stop"} until the move ends:
                </p>
                <ul className="list-disc space-y-1 pl-6">
                    {options.apps.map(({ id, name }) => (
                        <li key={id}>{name}</li>
                    ))}
                </ul>
            </div>
        </div>
    );
}

/** The Compute's other Servers the Volume cannot go to, each with why. */
function UnavailableServers({ options }: { options: VolumeMoveOptions }) {
    const refused = options.targets.filter(({ refusal }) => refusal);
    if (options.refusal || refused.length === 0) return null;
    return (
        <div className="space-y-1 text-copy-13 text-muted-foreground">
            <p>Not available:</p>
            <ul className="list-disc space-y-1 pl-6">
                {refused.map(({ id, refusal }) => (
                    <li key={id}>{refusal}</li>
                ))}
            </ul>
        </div>
    );
}

function CloseFooter({ onClose }: { onClose: () => void }) {
    return (
        <DialogFooter>
            <Button type="button" variant="outline" onClick={onClose}>
                Close
            </Button>
        </DialogFooter>
    );
}

function noServer(options: VolumeMoveOptions) {
    return options.targets.length === 0
        ? "This Compute has no other Server. Add a Server to move the Volume to."
        : "No other Server can take the Volume now.";
}

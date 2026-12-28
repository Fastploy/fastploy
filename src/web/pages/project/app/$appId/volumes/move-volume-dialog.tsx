import { zodResolver } from "@hookform/resolvers/zod";
import React from "react";
import { useForm } from "react-hook-form";
import { toast } from "sonner";
import { appContracts } from "@/shared/contracts/app";
import type { VolumeMoveOptions } from "@/shared/contracts/app/app-storage";
import { formatBytes } from "@/shared/format/number";
import { type ServerTargetValues, serverTargetFormZodModel } from "@/shared/model/server-target-edit.model";
import { ActionFormDialog } from "@/web/components/custom/action-form-dialog";
import { DialogFormFooter } from "@/web/components/custom/dialog-form-footer";
import { ErrorBlock } from "@/web/components/custom/error-block";
import { MomentField, usePickedMoment } from "@/web/components/custom/moment-field";
import { ServerTargetField } from "@/web/components/custom/server-target-field";
import { Alert, AlertDescription } from "@/web/components/ui/alert";
import { Button } from "@/web/components/ui/button";
import { DialogBody, DialogFooter } from "@/web/components/ui/dialog";
import { Label } from "@/web/components/ui/label";
import { SegmentedControl, SegmentedControlItem } from "@/web/components/ui/segmented-control";
import { SkeletonRows } from "@/web/components/ui/skeleton";
import { presentFailure } from "@/web/lib/api/problem-ui";
import { useApiQuery } from "@/web/lib/api/use-api";
import { useApiForm } from "@/web/lib/api/use-api-form";
import { useDateFormat } from "@/web/lib/hooks/use-date-format";
import { MoveVolumeProgress } from "./move-volume-progress";

/** How often a page asks how far a move is. */
export const MOVE_REFRESH_MS = 3_000;
const WHEN = "volume-move-when";
const MOVES = {
    live: "It keeps running while it is copied, then stops briefly for the last changes. ",
    stopped: "It stops while it is copied, then starts on the other Server. ",
};

/**
 * Moves a Volume to another Server of its Compute, now or at a set time. It moves with every Volume its Apps keep or
 * attach, since an App runs where its Volumes are; the Apps keep running while it is copied and stop for the last changes,
 * or stop for the whole copy on an almost full Server, and start on the other one. While it moves, the dialog shows how far it is.
 */
export function MoveVolumeDialog({
    volumeId,
    name,
    children,
}: {
    volumeId: string;
    /** What moves, as the page names it: a Volume's path or a database. */
    name: string;
    children: React.ReactNode;
}) {
    const [open, setOpen] = React.useState(false);
    const form = useForm<ServerTargetValues>({
        resolver: zodResolver(serverTargetFormZodModel),
        defaultValues: { serverId: "" },
    });
    const [later, setLater] = React.useState(false);
    const picked = usePickedMoment();
    const startsAt = (later && picked.moment) || null;
    const { formatDateTime } = useDateFormat();
    // What the open dialog's body last read.
    const { data: options } = useApiQuery(
        appContracts.getVolumeMoveOptions,
        { params: { volumeId } },
        { enabled: false },
    );
    const live = options?.move?.live ?? options?.live;
    const move = useApiForm(appContracts.moveVolume, {
        form,
        input: (body) => ({ params: { volumeId }, body: { ...body, startsAt } }),
        onSuccess: () => {
            if (startsAt) toast.success("Move planned", { description: `It moves at ${formatDateTime(startsAt)}.` });
            else
                toast.success(`Moving ${name}`, {
                    description: live ? "It keeps running while it is copied." : "It is stopped until the move ends.",
                });
        },
    });
    const close = () => setOpen(false);
    return (
        <ActionFormDialog
            open={open}
            onOpenChange={(next) => {
                setOpen(next);
                if (next) return;
                form.reset();
                setLater(false);
                picked.setTime({ wall: "" });
            }}
            size="md"
            form={form}
            mutation={move}
            className="contents"
            trigger={children}
            title={`Move ${name}`}
            description={`${live === undefined ? "" : MOVES[live ? "live" : "stopped"]}If anything goes wrong, it stays where it is.`}
        >
            {open && (
                <MoveVolumeBody volumeId={volumeId} form={form} onClose={close} ready={!later || startsAt !== null}>
                    <When later={later} onLater={setLater} picked={picked} />
                </MoveVolumeBody>
            )}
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
    ready,
    children,
}: {
    volumeId: string;
    form: ReturnType<typeof useForm<ServerTargetValues>>;
    onClose: () => void;
    /** Whether it says when the move starts. */
    ready: boolean;
    children: React.ReactNode;
}) {
    const {
        data: options,
        error,
        isFetchedAfterMount,
        refetch,
    } = useApiQuery(
        appContracts.getVolumeMoveOptions,
        { params: { volumeId } },
        { refetchOnMount: "always", refetchInterval: ({ state }) => (state.data?.move ? MOVE_REFRESH_MS : false) },
    );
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
    if (options.move) return <MoveVolumeProgress volumeId={volumeId} move={options.move} onClose={onClose} />;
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
                    <>
                        <ServerTargetField control={form.control} label="Move to" targets={able} />
                        {children}
                    </>
                )}
                <UnavailableServers options={options} />
            </DialogBody>
            {refusal ? (
                <CloseFooter onClose={onClose} />
            ) : (
                <DialogFormFooter onCancel={onClose} submitLabel="Move" disabled={!ready} />
            )}
        </>
    );
}

function When({
    later,
    onLater,
    picked,
}: {
    later: boolean;
    onLater: (later: boolean) => void;
    picked: ReturnType<typeof usePickedMoment>;
}) {
    return (
        <div className="space-y-3">
            <div className="flex flex-col items-start gap-2">
                <Label id={WHEN}>When</Label>
                <SegmentedControl
                    aria-labelledby={WHEN}
                    value={later ? "LATER" : "NOW"}
                    onValueChange={(value) => onLater(value === "LATER")}
                >
                    <SegmentedControlItem value="NOW">Now</SegmentedControlItem>
                    <SegmentedControlItem value="LATER">At a set time</SegmentedControlItem>
                </SegmentedControl>
            </div>
            {later && (
                <MomentField id="volume-move-time" picked={picked} words={(at) => `Starts at ${at}.`} step={60} />
            )}
        </div>
    );
}

/** What moves together and what stops for it. */
function MovePlan({ options }: { options: VolumeMoveOptions }) {
    return (
        <div className="space-y-3 text-copy-14">
            {options.serverName && (
                <p>
                    On <span className="text-foreground">{options.serverName}</span> now
                    {options.copyBytes ? `, with ${formatBytes(options.copyBytes)} to copy` : ""}.
                </p>
            )}
            {!options.live && (
                <Alert variant="warning">
                    <AlertDescription>
                        {options.serverName} is almost full, so it cannot copy this while it is in use: what is listed
                        below stops until the move ends.
                    </AlertDescription>
                </Alert>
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
                    {options.apps.length === 1 ? "This stops" : "These stop"}{" "}
                    {options.live ? "briefly at the end" : "until the move ends"}:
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

import { zodResolver } from "@hookform/resolvers/zod";
import React from "react";
import { useForm } from "react-hook-form";
import { toast } from "sonner";
import { appContracts } from "@/shared/contracts/app";
import type { ServerLossModel } from "@/shared/model/server-loss.model";
import { type ServerTargetValues, serverTargetFormZodModel } from "@/shared/model/server-target-edit.model";
import { lossWindowWords } from "@/shared/utils/server-loss.utils";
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
import { useDateFormat } from "@/web/lib/hooks/use-date-format";

const SOURCE_WORDS: Record<ServerLossModel["volumes"][number]["source"], string> = {
    CONTINUOUS: "its database's archive, to its end",
    VOLUME_BACKUP: "its latest Volume Backup",
    DATABASE_BACKUP: "its database's latest Backup, restored once the database runs",
    EMPTY: "nothing: it has no Backup and starts empty",
};

/**
 * "Restore on another Server" for an App whose Server was lost: its Volumes, with every Volume its Apps
 * keep or attach, are restored from their latest Backups on another Server, and the Apps start there. The confirmation
 * shows each Backup's time and the writes the restore cannot bring back, and warns that a Server that is only
 * unreachable may still be taking writes, which are kept apart and never merged.
 */
export function RestoreElsewhereDialog({
    appId,
    appName,
    children,
    open: openAs,
    onOpenChange,
}: {
    appId: string;
    appName: string;
    /** The button that opens it; none when something else opens it through `open`. */
    children?: React.ReactNode;
    open?: boolean;
    onOpenChange?: (open: boolean) => void;
}) {
    const [ownOpen, setOwnOpen] = React.useState(false);
    const open = openAs ?? ownOpen;
    const setOpen = (next: boolean) => {
        setOwnOpen(next);
        onOpenChange?.(next);
    };
    const form = useForm<ServerTargetValues>({
        resolver: zodResolver(serverTargetFormZodModel),
        defaultValues: { serverId: "" },
    });
    const restore = useApiForm(appContracts.restoreOnAnotherServer, {
        form,
        input: (body) => ({ params: { appId }, body }),
        onSuccess: () => {
            toast.success("Restoring on another Server", {
                description: "The App starts there once its Volumes are restored.",
            });
            setOpen(false);
        },
    });
    return (
        <ActionFormDialog
            open={open}
            onOpenChange={(next) => {
                setOpen(next);
                if (!next) form.reset();
            }}
            size="md"
            form={form}
            mutation={restore}
            className="contents"
            trigger={children}
            title={`Restore ${appName} on another Server`}
            description="Its Volumes are restored from their latest Backups on another Server, and the App starts there."
        >
            {open && <RestoreElsewhereBody appId={appId} form={form} onClose={() => setOpen(false)} />}
        </ActionFormDialog>
    );
}

/**
 * Mounted only while the dialog is open. Each opening waits for the Backups and Servers as they are now, and shows a
 * failed read instead of an earlier answer, which the App's page may still hold.
 */
function RestoreElsewhereBody({
    appId,
    form,
    onClose,
}: {
    appId: string;
    form: ReturnType<typeof useForm<ServerTargetValues>>;
    onClose: () => void;
}) {
    const {
        data: loss,
        error,
        isFetchedAfterMount,
        refetch,
    } = useApiQuery(appContracts.getServerLoss, { params: { appId } }, { refetchOnMount: "always" });
    if (error)
        return (
            <>
                <DialogBody>
                    <ErrorBlock presentation={presentFailure(error)} onRetry={refetch} />
                </DialogBody>
                <CloseFooter onClose={onClose} />
            </>
        );
    if (!loss || !isFetchedAfterMount)
        return (
            <DialogBody>
                <SkeletonRows label="Loading the Backups" />
            </DialogBody>
        );
    const able = loss.targets.filter(({ refusal }) => !refusal);
    const refusal = loss.refusal ?? (able.length === 0 ? "No other Server can take these Volumes now." : null);
    return (
        <>
            <DialogBody className="space-y-4">
                <RestorePlan loss={loss} />
                {refusal ? (
                    <Alert variant="warning">
                        <AlertDescription>{refusal}</AlertDescription>
                    </Alert>
                ) : (
                    <ServerTargetField control={form.control} label="Restore on" targets={able} />
                )}
            </DialogBody>
            {refusal ? (
                <CloseFooter onClose={onClose} />
            ) : (
                <DialogFormFooter onCancel={onClose} submitLabel="Restore on another Server" />
            )}
        </>
    );
}

/** Each Volume with the Backup it comes from and its time, then the writes that cannot come back. */
function RestorePlan({ loss }: { loss: ServerLossModel }) {
    const format = useDateFormat();
    const { formatDateTime } = format;
    return (
        <div className="space-y-3 text-copy-14">
            {loss.lostServer && (
                <p>
                    <span className="text-foreground">{loss.lostServer.name}</span> was lost at{" "}
                    {formatDateTime(loss.lostServer.lostAt, true)}.
                </p>
            )}
            <ul className="list-disc space-y-1 pl-6">
                {loss.volumes.map(({ id, appName, containerMountPath, source, backupAt, enlarged }) => (
                    <li key={id}>
                        <span className="font-mono">{containerMountPath}</span> of {appName}, from{" "}
                        {SOURCE_WORDS[source]}
                        {backupAt && ` (${formatDateTime(backupAt, true)})`}
                        {enlarged && <p className="text-muted-foreground">{enlarged}</p>}
                    </li>
                ))}
            </ul>
            {loss.apps.length > 1 && (
                <p className="text-muted-foreground">
                    {loss.apps.map(({ name }) => name).join(", ")} start on the new Server together, as they share these
                    Volumes.
                </p>
            )}
            {loss.lostServer && (
                <Alert variant="warning">
                    <AlertDescription>
                        {lossWindowWords(format, {
                            server: loss.lostServer.name,
                            lostAt: loss.lostServer.lostAt,
                            dataUpTo: loss.dataUpTo,
                            lastCommitAt: loss.lastCommitAt,
                            empty: loss.volumes.some(({ source }) => source === "EMPTY"),
                        })}
                    </AlertDescription>
                </Alert>
            )}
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

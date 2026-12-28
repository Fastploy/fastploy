import { type ReactNode, useState } from "react";
import { toast } from "sonner";
import { computeContracts } from "@/shared/contracts/app/compute";
import { ConfirmByName } from "@/web/components/custom/confirm-by-name";
import { Button } from "@/web/components/ui/button";
import {
    Dialog,
    DialogBody,
    DialogContent,
    DialogDescription,
    DialogFooter,
    DialogHeader,
    DialogTitle,
    DialogTrigger,
} from "@/web/components/ui/dialog";
import { useApiMutation } from "@/web/lib/api/use-api";
import { EraseDataField } from "@/web/pages/compute/compute-removal-content";

export function RemoveServerDialog({
    computeId,
    serverName,
    children,
}: {
    computeId: string;
    serverName: string;
    children: ReactNode;
}) {
    const [open, setOpen] = useState(false);
    const [confirmation, setConfirmation] = useState("");
    const [eraseData, setEraseData] = useState(false);

    const removeServer = useApiMutation(computeContracts.removeServer, {
        onSuccess: () => {
            toast.success("Server removal started");
            setOpen(false);
        },
    });
    const remove = () => removeServer.mutate({ params: { computeId }, body: { server: serverName, eraseData } });
    const pending = removeServer.isPending;

    return (
        <Dialog
            open={open}
            onOpenChange={(nextOpen) => {
                setOpen(nextOpen);
                if (!nextOpen) {
                    setConfirmation("");
                    setEraseData(false);
                }
            }}
        >
            <DialogTrigger asChild>{children}</DialogTrigger>
            <DialogContent>
                <DialogHeader>
                    <DialogTitle>Remove {serverName}?</DialogTitle>
                    <DialogDescription>
                        Starts its Apps and Cron jobs on other Servers before they stop here, then uninstalls Fastploy
                        from it. Databases and other Apps with Volumes move with their data: they pause briefly, or for
                        the whole move when this Server is almost full.
                    </DialogDescription>
                </DialogHeader>
                <DialogBody className="space-y-6">
                    <EraseDataField
                        id={`erase-server-data-${serverName}`}
                        from="this Server"
                        checked={eraseData}
                        onChange={setEraseData}
                    />
                    <ConfirmByName
                        id={`remove-server-${serverName}`}
                        name={serverName}
                        value={confirmation}
                        onChange={setConfirmation}
                    />
                </DialogBody>
                <DialogFooter>
                    <Button variant="outline" onClick={() => setOpen(false)}>
                        Cancel
                    </Button>
                    <Button variant="destructive" disabled={pending || confirmation !== serverName} onClick={remove}>
                        Remove Server
                    </Button>
                </DialogFooter>
            </DialogContent>
        </Dialog>
    );
}

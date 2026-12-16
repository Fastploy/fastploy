import { type ReactNode, useState } from "react";
import { toast } from "sonner";
import { computeContracts } from "@/shared/contracts/app/compute";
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
    DialogTrigger,
} from "@/web/components/ui/dialog";
import { useApiMutation } from "@/web/lib/api/use-api";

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
                        from it. Apps that keep data on it stop while their Volumes are copied.
                    </DialogDescription>
                </DialogHeader>
                <DialogBody className="space-y-6">
                    <label htmlFor={`erase-server-data-${serverName}`} className="flex items-start gap-3 text-copy-14">
                        <Checkbox
                            id={`erase-server-data-${serverName}`}
                            checked={eraseData}
                            onCheckedChange={(checked) => setEraseData(checked === true)}
                            className="mt-1"
                        />
                        <span>Also wipe Replicated volume data from this Server. Local data is always deleted.</span>
                    </label>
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

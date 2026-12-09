import { CopyButton } from "@/web/components/custom/copy-button";
import { Button } from "@/web/components/ui/button";
import { DialogBody, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/web/components/ui/dialog";
import { Textarea } from "@/web/components/ui/textarea";
import { useDialogContext } from "@/web/lib/states/dialog-context";

export function PublicDeployKeyDialog({ publicKey }: { publicKey: string }) {
    const { closeDialog } = useDialogContext();

    return (
        <>
            <DialogHeader>
                <DialogTitle>Public deploy key</DialogTitle>
                <DialogDescription>Add this public key as a deploy key in your Git provider.</DialogDescription>
            </DialogHeader>
            <DialogBody>
                <Textarea readOnly value={publicKey} className="min-h-32 font-mono text-xs" />
            </DialogBody>
            <DialogFooter>
                <CopyButton value={publicKey} label="public deploy key" />
                <Button type="button" onClick={() => closeDialog(true)}>
                    Close
                </Button>
            </DialogFooter>
        </>
    );
}

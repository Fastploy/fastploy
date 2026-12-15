import { useState } from "react";
import { appContracts } from "@/shared/contracts/app";
import { Button } from "@/web/components/ui/button";
import { Dialog, DialogBody, DialogContent, DialogFooter, DialogHeader, DialogTitle } from "@/web/components/ui/dialog";
import { Input } from "@/web/components/ui/input";
import { Label } from "@/web/components/ui/label";
import { useApiMutation } from "@/web/lib/api/use-api";
import { Toast } from "@/web/lib/utils/toast.utils";

/** What renaming needs of a Project. */
type ExistingProject = { id: string; name: string };

/** Renames a Project; a new one is named after its first App by the New menu. */
export function EditProjectDialog({
    existingItem,
    open,
    onOpenChange,
}: {
    existingItem: ExistingProject;
    open: boolean;
    onOpenChange: (open: boolean) => void;
}) {
    const [name, setName] = useState(existingItem.name);
    const rename = useApiMutation(appContracts.renameProject, { problems: "caller" });
    const canSave = Boolean(name.trim());
    const save = async () => {
        const renamed = await Toast.fromMutation(
            () => rename.mutateAsync({ body: { projectId: existingItem.id, name } }),
            "Project renamed",
        );
        if (renamed) onOpenChange(false);
    };

    return (
        <Dialog open={open} onOpenChange={onOpenChange}>
            <DialogContent>
                <DialogHeader>
                    <DialogTitle>Rename Project</DialogTitle>
                </DialogHeader>
                <form
                    className="contents"
                    onSubmit={(event) => {
                        event.preventDefault();
                        if (canSave) void save();
                    }}
                >
                    <DialogBody className="space-y-6">
                        <div className="flex flex-col gap-3">
                            <Label htmlFor="project-name">Name</Label>
                            <Input
                                id="project-name"
                                value={name}
                                data-autofocus=""
                                onChange={(event) => setName(event.target.value)}
                            />
                        </div>
                    </DialogBody>
                    <DialogFooter>
                        <Button type="button" variant="outline" onClick={() => onOpenChange(false)}>
                            Cancel
                        </Button>
                        <Button type="submit" disabled={!canSave}>
                            Rename
                        </Button>
                    </DialogFooter>
                </form>
            </DialogContent>
        </Dialog>
    );
}

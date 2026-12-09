import { IconPlus as Plus } from "@tabler/icons-react";
import { useNavigate } from "@tanstack/react-router";
import { useState } from "react";
import { appContracts } from "@/shared/contracts/app";
import type { ComputeOptionModel } from "@/shared/model/compute-management.model";
import { CatchUtils } from "@/shared/utils/catch.utils";
import { projectPath } from "@/shared/utils/dashboard-paths.utils";
import { ChoiceSelect } from "@/web/components/custom/choice-select";
import { Button } from "@/web/components/ui/button";
import {
    Dialog,
    DialogBody,
    DialogContent,
    DialogFooter,
    DialogHeader,
    DialogTitle,
    DialogTrigger,
} from "@/web/components/ui/dialog";
import { Input } from "@/web/components/ui/input";
import { Label } from "@/web/components/ui/label";
import { useApiMutation } from "@/web/lib/api/use-api";
import { Toast } from "@/web/lib/utils/toast.utils";

/** What renaming needs of an existing Project. */
type ExistingProject = { id: string; name: string };

export function EditProjectDialog({
    children,
    existingItem,
    computeResources = [],
    open: controlledOpen,
    onOpenChange,
}: {
    children?: React.ReactNode;
    existingItem?: ExistingProject;
    computeResources?: ComputeOptionModel[];
    /** Controlled mode: render without a trigger (e.g. from a dropdown action). */
    open?: boolean;
    onOpenChange?: (open: boolean) => void;
}) {
    const [internalOpen, setInternalOpen] = useState(false);
    const isControlled = controlledOpen !== undefined;
    const open = isControlled ? controlledOpen : internalOpen;
    const setOpen = (value: boolean) => {
        if (isControlled) onOpenChange?.(value);
        else setInternalOpen(value);
    };
    const [name, setName] = useState(existingItem?.name ?? "");
    const [computeId, setComputeId] = useState(computeResources[0]?.id ?? "");

    const canSave = Boolean(name.trim()) && (Boolean(existingItem) || Boolean(computeId));
    const save = useSaveProject(existingItem, () => setOpen(false));
    const copy = existingItem ? EDIT_COPY : CREATE_COPY;

    return (
        <Dialog open={open} onOpenChange={setOpen}>
            {!isControlled && (
                <DialogTrigger asChild>
                    {children ?? (
                        <Button>
                            <Plus /> Create Project
                        </Button>
                    )}
                </DialogTrigger>
            )}
            <DialogContent>
                <DialogHeader>
                    <DialogTitle>{copy.title}</DialogTitle>
                </DialogHeader>
                <form
                    className="contents"
                    onSubmit={(event) => {
                        event.preventDefault();
                        if (canSave) void save(name, computeId);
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
                        {!existingItem && (
                            <div className="flex flex-col gap-3">
                                <Label>Runs on</Label>
                                <ChoiceSelect
                                    value={computeId}
                                    onValueChange={setComputeId}
                                    placeholder="Select Compute"
                                    triggerProps={{ "aria-label": "Compute" }}
                                    options={[...computeResources.map(({ id, name }) => ({ value: id, label: name }))]}
                                />
                            </div>
                        )}
                    </DialogBody>
                    <DialogFooter>
                        <Button type="button" variant="outline" onClick={() => setOpen(false)}>
                            Cancel
                        </Button>
                        <Button type="submit" disabled={!canSave}>
                            {copy.submit}
                        </Button>
                    </DialogFooter>
                </form>
            </DialogContent>
        </Dialog>
    );
}

const CREATE_COPY = { title: "Create Project", submit: "Create Project" };
const EDIT_COPY = { title: "Rename Project", submit: "Rename" };

/** Saves the Project, then opens a new one: it is empty, and its canvas is where the first App gets added. */
function useSaveProject(existingItem: ExistingProject | undefined, onSaved: () => void) {
    const navigate = useNavigate();
    const save = useApiMutation(appContracts.saveProject, { problems: "caller" });
    return async (name: string, computeId: string) => {
        const saved = await Toast.fromMutation(
            () =>
                save.mutateAsync({
                    body: { projectName: name, projectId: existingItem?.id, computeId: computeId || undefined },
                }),
            existingItem ? "Project renamed" : "Project created",
        );
        if (!saved) return;
        onSaved();
        if (saved.created) CatchUtils.detach(navigate({ href: projectPath(saved.id) }), "open the Project");
    };
}

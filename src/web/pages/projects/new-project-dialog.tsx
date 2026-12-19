import { zodResolver } from "@hookform/resolvers/zod";
import { useForm } from "react-hook-form";
import { toast } from "sonner";
import type * as z from "zod";
import type { OutputOf } from "@/shared/api/client";
import { appContracts } from "@/shared/contracts/app";
import type { ComputeOptionModel } from "@/shared/model/compute-management.model";
import { InputFormField } from "@/web/components/custom/input-form-field";
import SelectFormField from "@/web/components/custom/select-form-field";
import { SubmitButton } from "@/web/components/custom/submit-button";
import { Button } from "@/web/components/ui/button";
import {
    Dialog,
    DialogBody,
    DialogContent,
    DialogDescription,
    DialogFooter,
    DialogHeader,
    DialogTitle,
} from "@/web/components/ui/dialog";
import { Form } from "@/web/components/ui/form";
import { useApiForm } from "@/web/lib/api/use-api-form";
import { Actions } from "@/web/lib/utils/actions.utils";

type NewProject = z.infer<typeof appContracts.createProject.body>;
export type CreatedProject = OutputOf<typeof appContracts.createProject>;

/** The dialog focuses the field marked so as it opens, rather than itself. */
const FOCUSED_ON_OPEN = { "data-autofocus": "" };

/**
 * Names a new Project, and with more than one Compute asks where it runs, then creates it empty: its Apps and
 * databases are added on its canvas. A name already taken is numbered by the server; any refusal shows here.
 */
export function NewProjectDialog({
    open,
    onOpenChange,
    computes,
    onCreated,
}: {
    open: boolean;
    onOpenChange: (open: boolean) => void;
    computes: ComputeOptionModel[];
    onCreated: (project: CreatedProject) => void;
}) {
    return (
        <Dialog open={open} onOpenChange={onOpenChange}>
            <DialogContent size="sm">
                <DialogHeader>
                    <DialogTitle>New Project</DialogTitle>
                    <DialogDescription>Then add its Apps and databases on its canvas.</DialogDescription>
                </DialogHeader>
                <NewProjectForm computes={computes} onCancel={() => onOpenChange(false)} onCreated={onCreated} />
            </DialogContent>
        </Dialog>
    );
}

function NewProjectForm({
    computes,
    onCancel,
    onCreated,
}: {
    computes: ComputeOptionModel[];
    onCancel: () => void;
    onCreated: (project: CreatedProject) => void;
}) {
    const form = useForm<NewProject>({
        resolver: zodResolver(appContracts.createProject.body),
        defaultValues: { name: "", computeId: computes[0]?.id },
    });
    const create = useApiForm(appContracts.createProject, {
        form,
        input: (values) => ({ body: values }),
        onSuccess: (project) => {
            toast.success(`Project ${project.name} created`);
            onCreated(project);
        },
    });
    return (
        <Form {...form}>
            <form className="contents" aria-label="New Project" onSubmit={Actions.handler(create.submit)}>
                <DialogBody className="space-y-4">
                    <InputFormField
                        control={form.control}
                        name="name"
                        label="Name"
                        inputProps={{ autoComplete: "off", ...FOCUSED_ON_OPEN }}
                    />
                    {computes.length > 1 && (
                        <SelectFormField
                            form={form}
                            name="computeId"
                            label="Runs on"
                            values={computes.map(({ id, name }) => [id, name])}
                        />
                    )}
                    {create.problem && (
                        <p role="alert" className="text-copy-13 text-danger">
                            {create.problem.summary}
                        </p>
                    )}
                </DialogBody>
                <DialogFooter>
                    <Button type="button" variant="outline" onClick={onCancel}>
                        Cancel
                    </Button>
                    <SubmitButton pending={create.isPending}>Create</SubmitButton>
                </DialogFooter>
            </form>
        </Form>
    );
}

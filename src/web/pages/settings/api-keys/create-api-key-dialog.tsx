import { zodResolver } from "@hookform/resolvers/zod";
import { useForm } from "react-hook-form";
import type { z } from "zod";
import { appContracts } from "@/shared/contracts/app";
import {
    type RestApiKeyCreateModel,
    restApiKeyCreateZodModel,
    restApiKeyRoleChoices,
} from "@/shared/model/rest-api-key.model";
import { InputFormField } from "@/web/components/custom/input-form-field";
import { LabeledFormField } from "@/web/components/custom/labeled-form-field";
import { type ChecklistProject, ProjectChecklist } from "@/web/components/custom/project-checklist";
import SelectFormField from "@/web/components/custom/select-form-field";
import { Button } from "@/web/components/ui/button";
import { DialogBody, DialogFooter, DialogHeader, DialogTitle } from "@/web/components/ui/dialog";
import { Form } from "@/web/components/ui/form";
import { useApiMutation } from "@/web/lib/api/use-api";
import { useDialogContext } from "@/web/lib/states/dialog-context";
import { Actions } from "@/web/lib/utils/actions.utils";
import { Toast } from "@/web/lib/utils/toast.utils";

export type KeyProject = ChecklistProject;

export function CreateApiKeyDialog({
    projects,
    onCreated,
}: {
    projects: KeyProject[];
    onCreated: (rawApiKey: string) => void;
}) {
    const { closeDialog } = useDialogContext();
    const form = useForm<z.input<typeof restApiKeyCreateZodModel>, unknown, z.output<typeof restApiKeyCreateZodModel>>({
        resolver: zodResolver(restApiKeyCreateZodModel),
        defaultValues: { name: "", expiresAt: null, role: "FULL", projectIds: [] },
    });

    const create = useApiMutation(appContracts.createApiKey, { problems: "caller" });

    const onSubmit = async (data: RestApiKeyCreateModel) => {
        const result = await Toast.fromMutation(
            () => create.mutateAsync({ body: data }),
            "API key created",
            "Creating…",
        );
        const rawApiKey = result?.rawApiKey;
        if (rawApiKey) {
            closeDialog(true);
            onCreated(rawApiKey);
        }
    };

    return (
        <>
            <DialogHeader>
                <DialogTitle>Create API key</DialogTitle>
            </DialogHeader>
            <Form {...form}>
                <form onSubmit={Actions.handler(form.handleSubmit(onSubmit))} className="contents">
                    <DialogBody className="space-y-6">
                        <InputFormField
                            control={form.control}
                            name="name"
                            label="Name"
                            inputProps={{ placeholder: "GitHub Actions" }}
                        />

                        <InputFormField
                            control={form.control}
                            name="expiresAt"
                            label="Expires (optional)"
                            inputProps={(field) => ({
                                type: "date",
                                // Keys expire at midnight UTC, so the earliest useful date is tomorrow.
                                min: new Date(Date.now() + 86_400_000).toISOString().slice(0, 10),
                                value:
                                    field.value instanceof Date
                                        ? field.value.toISOString().slice(0, 10)
                                        : (field.value ?? ""),
                            })}
                        />

                        <SelectFormField form={form} name="role" label="Access" values={restApiKeyRoleChoices} />

                        {projects.length > 0 && (
                            <LabeledFormField
                                control={form.control}
                                name="projectIds"
                                label="Projects"
                                description="None selected = all Projects."
                                render={({ field }) => (
                                    <ProjectChecklist
                                        projects={projects}
                                        value={field.value ?? []}
                                        onChange={field.onChange}
                                    />
                                )}
                            />
                        )}
                    </DialogBody>
                    <DialogFooter>
                        <Button type="button" variant="outline" onClick={() => closeDialog()}>
                            Cancel
                        </Button>
                        <Button type="submit">Create key</Button>
                    </DialogFooter>
                </form>
            </Form>
        </>
    );
}

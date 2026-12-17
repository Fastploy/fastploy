import { zodResolver } from "@hookform/resolvers/zod";
import {
    IconBrandGithubFilled as GithubIcon,
    IconBrandGit as GitIcon,
    IconBrandGitlab as GitlabIcon,
} from "@tabler/icons-react";
import { useForm } from "react-hook-form";
import { toast } from "sonner";
import { appContracts } from "@/shared/contracts/app";
import type { GitConnectionView } from "@/shared/contracts/app/integrations";
import { type GitConnectionEditModel, gitConnectionEditZodModel } from "@/shared/model/git-connection-edit.model";
import { ActionFormDialog } from "@/web/components/custom/action-form-dialog";
import { ChoiceSelect } from "@/web/components/custom/choice-select";
import { DialogFormFooter } from "@/web/components/custom/dialog-form-footer";
import { InputFormField } from "@/web/components/custom/input-form-field";
import { LabeledFormField } from "@/web/components/custom/labeled-form-field";
import { DialogBody } from "@/web/components/ui/dialog";
import { useApiForm } from "@/web/lib/api/use-api-form";
import { useOpenState } from "@/web/lib/hooks/use-open-state";
import { switchHost } from "./git-connection.utils";

export function GitConnectionDialog({
    children,
    connection,
    ...props
}: {
    /** The button that opens it; omit it and control `open` to open it from a menu. */
    children?: React.ReactNode;
    connection?: GitConnectionView;
    open?: boolean;
    onOpenChange?: (open: boolean) => void;
}) {
    const [open, setOpen] = useOpenState(props.open, props.onOpenChange);
    const form = useForm<GitConnectionEditModel>({
        resolver: zodResolver(gitConnectionEditZodModel),
        defaultValues: toValues(connection),
    });
    const save = useApiForm(appContracts.saveGitConnection, {
        form,
        input: (data) => ({ body: { ...data, id: connection?.id } }),
        onSuccess: () => {
            toast.success("Git Connection saved");
            setOpen(false);
        },
    });
    return (
        <ActionFormDialog
            open={open}
            onOpenChange={setOpen}
            size="sm"
            form={form}
            mutation={save}
            className="contents"
            trigger={children}
            title={connection ? "Edit Git Connection" : "Add Git Connection"}
        >
            <DialogBody className="space-y-4">
                <InputFormField control={form.control} name="name" label="Name" />
                <LabeledFormField
                    control={form.control}
                    name="provider"
                    label="Provider"
                    render={({ field }) => (
                        <ChoiceSelect
                            value={field.value}
                            onValueChange={(provider) => {
                                switchHost(form, field.value, provider as GitConnectionEditModel["provider"]);
                                field.onChange(provider);
                            }}
                            formControl
                            options={[
                                {
                                    value: "GITHUB",
                                    label: (
                                        <span className="flex items-center gap-2">
                                            <GithubIcon className="size-4" />
                                            GitHub
                                        </span>
                                    ),
                                },
                                {
                                    value: "GITLAB",
                                    label: (
                                        <span className="flex items-center gap-2">
                                            <GitlabIcon className="size-4" />
                                            GitLab
                                        </span>
                                    ),
                                },
                                {
                                    value: "GENERIC",
                                    label: (
                                        <span className="flex items-center gap-2">
                                            <GitIcon className="size-4 text-muted-foreground" />
                                            Other Git host
                                        </span>
                                    ),
                                },
                            ]}
                        />
                    )}
                />
                <InputFormField
                    control={form.control}
                    name="host"
                    label="Host"
                    inputProps={{ placeholder: "github.com" }}
                />
                <InputFormField control={form.control} name="username" label="Username" />
                <InputFormField
                    control={form.control}
                    name="token"
                    label="Token"
                    description={connection && "Leave empty to keep the saved token. Another host needs its own."}
                    inputProps={{ type: "password" }}
                />
            </DialogBody>
            <DialogFormFooter
                onCancel={() => setOpen(false)}
                submitLabel={connection ? "Save changes" : "Add Git Connection"}
            />
        </ActionFormDialog>
    );
}

function toValues(connection?: GitConnectionView): GitConnectionEditModel {
    return connection
        ? { ...connection, provider: connection.provider as GitConnectionEditModel["provider"], token: "" }
        : { name: "", provider: "GENERIC", host: "", username: "", token: "" };
}

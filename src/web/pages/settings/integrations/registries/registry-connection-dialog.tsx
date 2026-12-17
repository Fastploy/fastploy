import { zodResolver } from "@hookform/resolvers/zod";
import {
    IconBrandDocker as DockerIcon,
    IconArrowUpRight as ExternalIcon,
    IconBrandGithubFilled as GithubIcon,
    IconBrandGitlab as GitlabIcon,
} from "@tabler/icons-react";
import { type UseFormReturn, useForm, useWatch } from "react-hook-form";
import { toast } from "sonner";
import { appContracts } from "@/shared/contracts/app";
import type { RegistryConnectionView } from "@/shared/contracts/app/integrations";
import {
    type ContainerRegistryConnectionEditModel,
    containerRegistryConnectionEditZodModel,
    type RegistryConnectionChoice,
} from "@/shared/model/container-registry-connection-edit.model";
import { ActionFormDialog } from "@/web/components/custom/action-form-dialog";
import { ChoiceSelect } from "@/web/components/custom/choice-select";
import { DialogFormFooter } from "@/web/components/custom/dialog-form-footer";
import { InputFormField } from "@/web/components/custom/input-form-field";
import { LabeledFormField } from "@/web/components/custom/labeled-form-field";
import { ProductIcon } from "@/web/components/custom/product-icons";
import { DialogBody } from "@/web/components/ui/dialog";
import { HelpHint } from "@/web/components/ui/help-hint";
import { useApiForm } from "@/web/lib/api/use-api-form";
import { useOpenState } from "@/web/lib/hooks/use-open-state";
import { applyProviderDefaults, type Provider } from "./registry-connection.utils";

/**
 * GHCR accepts only classic personal access tokens, not GitHub App tokens, so Fastploy cannot connect it through
 * its GitHub App. This opens GitHub's token form with the one scope a pull needs already ticked.
 */
export const GHCR_TOKEN_URL =
    "https://github.com/settings/tokens/new?scopes=read:packages&description=Fastploy%20container%20registry";

const providerOptions = [
    { value: "DOCKER_HUB", label: <ProviderLabel icon={<DockerIcon className="size-4" />}>Docker Hub</ProviderLabel> },
    {
        value: "GHCR",
        label: <ProviderLabel icon={<GithubIcon className="size-4" />}>GitHub Container Registry</ProviderLabel>,
    },
    { value: "GITLAB", label: <ProviderLabel icon={<GitlabIcon className="size-4" />}>GitLab Registry</ProviderLabel> },
    {
        value: "GENERIC",
        label: (
            <ProviderLabel icon={<ProductIcon.containerRegistry className="size-4 text-muted-foreground" />}>
                Other registry
            </ProviderLabel>
        ),
    },
];

function ProviderLabel({ icon, children }: { icon: React.ReactNode; children: React.ReactNode }) {
    return (
        <span className="flex items-center gap-2">
            {icon} {children}
        </span>
    );
}

export function RegistryConnectionDialog({
    children,
    connection,
    githubUsername,
    onSaved,
    ...props
}: {
    /** The button that opens it; omit it and control `open` to open it from a menu. */
    children?: React.ReactNode;
    connection?: RegistryConnectionView;
    /** The login of a personal GitHub account connected to Fastploy, which GHCR takes as the username. */
    githubUsername?: string;
    open?: boolean;
    onOpenChange?: (open: boolean) => void;
    /** Told the connection once it is saved, as the image picker lists it. */
    onSaved?: (connection: RegistryConnectionChoice) => void;
}) {
    const [open, setOpen] = useOpenState(props.open, props.onOpenChange);
    const form = useForm<ContainerRegistryConnectionEditModel>({
        resolver: zodResolver(containerRegistryConnectionEditZodModel),
        defaultValues: toValues(connection),
    });
    const save = useApiForm(appContracts.saveRegistryConnection, {
        form,
        input: (data) => ({ body: { ...data, id: connection?.id } }),
        onSuccess: ({ message, connection: saved }) => {
            // Says when the token could not be checked, or how many running Apps got new credentials.
            toast.success(message ?? "Container Registry saved");
            setOpen(false);
            onSaved?.(saved);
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
            title={connection ? "Edit Container Registry" : "Add Container Registry"}
        >
            <DialogBody className="space-y-4">
                <RegistryFields form={form} editing={!!connection} githubUsername={githubUsername} />
            </DialogBody>
            <DialogFormFooter
                onCancel={() => setOpen(false)}
                submitLabel={connection ? "Save changes" : "Add Container Registry"}
            />
        </ActionFormDialog>
    );
}

function RegistryFields({
    form,
    editing,
    githubUsername,
}: {
    form: UseFormReturn<ContainerRegistryConnectionEditModel>;
    editing: boolean;
    githubUsername?: string;
}) {
    const provider = useWatch({ control: form.control, name: "provider" });
    return (
        <>
            <InputFormField control={form.control} name="name" label="Name" />
            <LabeledFormField
                control={form.control}
                name="provider"
                label="Provider"
                render={({ field }) => (
                    <ChoiceSelect
                        value={field.value}
                        onValueChange={(value) => {
                            applyProviderDefaults(form, field.value, value as Provider, githubUsername);
                            field.onChange(value);
                        }}
                        formControl
                        options={providerOptions}
                    />
                )}
            />
            <InputFormField
                control={form.control}
                name="registryHost"
                label={
                    <span className="flex items-center gap-2">
                        Registry host
                        <HelpHint>Add an owner, like ghcr.io/acme, to use it only for that owner's images.</HelpHint>
                    </span>
                }
                inputProps={{ placeholder: "ghcr.io" }}
            />
            <InputFormField control={form.control} name="username" label="Username" />
            <InputFormField
                control={form.control}
                name="password"
                label="Token or password"
                description={
                    provider === "GHCR" ? (
                        <GhcrTokenHint />
                    ) : (
                        editing && "Leave empty to keep the saved one. Another registry needs its own."
                    )
                }
                inputProps={{ type: "password" }}
            />
        </>
    );
}

function GhcrTokenHint() {
    return (
        <>
            GitHub needs a classic token with read:packages.{" "}
            <a
                href={GHCR_TOKEN_URL}
                target="_blank"
                rel="noreferrer"
                className="inline-flex items-center gap-1 underline"
            >
                Create one on GitHub
                <ExternalIcon className="size-3.5" aria-hidden />
            </a>
        </>
    );
}

function toValues(connection?: RegistryConnectionView): ContainerRegistryConnectionEditModel {
    return connection
        ? {
              ...connection,
              provider: connection.provider as ContainerRegistryConnectionEditModel["provider"],
              password: "",
          }
        : { name: "", provider: "GENERIC", registryHost: "", username: "", password: "" };
}

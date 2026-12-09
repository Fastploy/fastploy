import { zodResolver } from "@hookform/resolvers/zod";
import { IconChevronDown as ChevronDown } from "@tabler/icons-react";
import { useEffect, useMemo } from "react";
import { useForm } from "react-hook-form";
import { toast } from "sonner";
import type { z } from "zod";
import { appContracts } from "@/shared/contracts/app";
import type { StorageConnectionView } from "@/shared/contracts/app/integrations";
import {
    type ObjectStorageConnectionEditModel,
    objectStorageConnectionEditZodModel,
} from "@/shared/model/object-storage-connection-edit.model";
import { ActionFormDialog } from "@/web/components/custom/action-form-dialog";
import { DialogFormFooter } from "@/web/components/custom/dialog-form-footer";
import { InputFormField } from "@/web/components/custom/input-form-field";
import { SwitchFormField } from "@/web/components/custom/switch-form-field";
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@/web/components/ui/collapsible";
import { DialogBody } from "@/web/components/ui/dialog";
import { HelpHint } from "@/web/components/ui/help-hint";
import { useApiForm } from "@/web/lib/api/use-api-form";
import { useOpenState } from "@/web/lib/hooks/use-open-state";

/** The region each kind of storage signs requests with; a wrong one fails the connection test. */
const REGION_HINT =
    "Cloudflare R2: auto. Amazon S3: the bucket's region. Others: the region your provider names, or us-east-1, as for MinIO.";

/** Why a role: each consumer gets a credential for its own folder, which Amazon S3 and other STS storage mint. */
const ROLE_HINT =
    "Each Compute's registry, each database's WAL stream and each Backup get a key for their own folder. On Amazon S3 the key needs sts:GetFederationToken, or name a role it may assume whose sessions can last 12 hours. Other storage that offers STS, such as MinIO, needs a role too; without one, its key reaches the whole bucket and only images and the Backups of Production Environments use it.";

export default function ObjectStorageConnectionEditOverlay({
    children,
    target,
    ...props
}: {
    /** The button that opens it; omit it and control `open` to open it from a menu. */
    children?: React.ReactNode;
    target?: StorageConnectionView;
    open?: boolean;
    onOpenChange?: (open: boolean) => void;
}) {
    const [isOpen, setIsOpen] = useOpenState(props.open, props.onOpenChange);

    const defaults: z.input<typeof objectStorageConnectionEditZodModel> = useMemo(
        () =>
            target
                ? {
                      id: target.id,
                      name: target.name,
                      endpoint: target.endpoint,
                      region: target.region,
                      bucketName: target.bucketName,
                      usePathStyle: target.usePathStyle,
                      storageClass: target.storageClass ?? undefined,
                      roleArn: target.roleArn ?? "",
                      accessKeyId: "",
                      secretKey: "",
                  }
                : {
                      name: "",
                      endpoint: "",
                      region: "",
                      bucketName: "",
                      usePathStyle: true,
                      roleArn: "",
                      accessKeyId: "",
                      secretKey: "",
                  },
        [target],
    );

    const form = useForm<
        z.input<typeof objectStorageConnectionEditZodModel>,
        unknown,
        z.output<typeof objectStorageConnectionEditZodModel>
    >({
        resolver: zodResolver(objectStorageConnectionEditZodModel),
        defaultValues: defaults,
    });

    const save = useApiForm(appContracts.saveStorageConnection, {
        form,
        input: (payload: ObjectStorageConnectionEditModel) => ({ body: { ...payload, id: target?.id } }),
        onSuccess: ({ message }) => {
            form.reset();
            // A message after saving names what still holds the old keys.
            if (message) toast.warning(message);
            else toast.success("Storage Connection saved");
            setIsOpen(false);
        },
    });

    useEffect(() => {
        form.reset(defaults);
    }, [defaults, form]);

    return (
        <ActionFormDialog
            open={isOpen}
            onOpenChange={setIsOpen}
            size="sm"
            form={form}
            mutation={save}
            className="contents"
            trigger={children}
            title={target ? "Edit Storage Connection" : "Add Storage Connection"}
        >
            <DialogBody className="space-y-4">
                {target && (
                    <p className="text-copy-13 text-muted-foreground">
                        To change where data goes, add a new Storage Connection.
                    </p>
                )}
                <InputFormField control={form.control} name="name" label="Name" />
                <InputFormField
                    control={form.control}
                    name="endpoint"
                    label="Endpoint"
                    inputProps={{ readOnly: Boolean(target), placeholder: "https://…" }}
                />
                <InputFormField
                    control={form.control}
                    name="region"
                    label={
                        <span className="flex items-center gap-2">
                            Region
                            <HelpHint>{REGION_HINT}</HelpHint>
                        </span>
                    }
                    inputProps={{ readOnly: Boolean(target), placeholder: "auto for R2, e.g. eu-central-1" }}
                />
                <InputFormField
                    control={form.control}
                    name="bucketName"
                    label="Bucket"
                    inputProps={{ readOnly: Boolean(target) }}
                />
                <InputFormField control={form.control} name="accessKeyId" label="Access key" />
                <InputFormField
                    control={form.control}
                    name="secretKey"
                    label="Secret key"
                    description={target && "Leave both keys empty to keep the saved ones."}
                    inputProps={{ type: "password" }}
                />
                <Collapsible className="group/advanced space-y-4">
                    <CollapsibleTrigger className="flex items-center gap-1 rounded-sm text-label-13 text-muted-foreground outline-none hover:text-foreground focus-visible:focus-ring">
                        Advanced
                        <ChevronDown
                            aria-hidden="true"
                            className="size-4 transition-transform duration-fast group-data-[state=open]/advanced:rotate-180"
                        />
                    </CollapsibleTrigger>
                    <CollapsibleContent className="space-y-4">
                        <InputFormField
                            control={form.control}
                            name="storageClass"
                            label="Storage class (optional)"
                            inputProps={(field) => ({ placeholder: "STANDARD", value: field.value ?? "" })}
                        />
                        <InputFormField
                            control={form.control}
                            name="roleArn"
                            label={
                                <span className="flex items-center gap-2">
                                    Role to assume (optional)
                                    <HelpHint>{ROLE_HINT}</HelpHint>
                                </span>
                            }
                            inputProps={(field) => ({ placeholder: "arn:aws:iam::…:role/…", value: field.value ?? "" })}
                        />
                        <SwitchFormField
                            control={form.control}
                            name="usePathStyle"
                            label="Path-style URLs"
                            description="On for R2, MinIO and most S3-compatible storage."
                            disabled={Boolean(target)}
                        />
                    </CollapsibleContent>
                </Collapsible>
            </DialogBody>
            <DialogFormFooter
                onCancel={() => setIsOpen(false)}
                submitLabel={target ? "Save changes" : "Add Storage Connection"}
            />
        </ActionFormDialog>
    );
}

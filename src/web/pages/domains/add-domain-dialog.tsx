import { zodResolver } from "@hookform/resolvers/zod";
import { IconCirclePlusFilled as Plus } from "@tabler/icons-react";
import { useState } from "react";
import { useForm } from "react-hook-form";
import { toast } from "sonner";
import { domainContracts } from "@/shared/contracts/app/domains";
import { type DomainCreateModel, domainCreateZodModel } from "@/shared/model/domain.model";
import { ActionFormDialog } from "@/web/components/custom/action-form-dialog";
import { DialogFormFooter } from "@/web/components/custom/dialog-form-footer";
import { InputFormField } from "@/web/components/custom/input-form-field";
import { Button } from "@/web/components/ui/button";
import { DialogBody } from "@/web/components/ui/dialog";
import { useApiForm } from "@/web/lib/api/use-api-form";

const defaults = { name: "" };

/**
 * Adds a domain by its name alone, then opens it to show the one record that proves it is yours. Each App that uses a
 * hostname below it decides the Compute that hostname goes to.
 */
export function AddDomainDialog() {
    const [isOpen, setIsOpen] = useState(false);
    const form = useForm<DomainCreateModel>({ resolver: zodResolver(domainCreateZodModel), defaultValues: defaults });
    const add = useApiForm(domainContracts.addDomain, {
        form,
        input: (body) => ({ body }),
        onSuccess: ({ domainId }) => {
            form.reset(defaults);
            toast.success("Domain added");
            setIsOpen(false);
            // The list opens the domain named in `?domain=`.
            window.history.replaceState(null, "", `?${new URLSearchParams({ domain: domainId })}`);
        },
    });

    return (
        <ActionFormDialog
            open={isOpen}
            onOpenChange={setIsOpen}
            size="sm"
            form={form}
            mutation={add}
            className="contents"
            trigger={
                <Button>
                    <Plus /> Add domain
                </Button>
            }
            title="Add domain"
            description="Then add the DNS record it shows, which proves the domain is yours. App domains below it are added from an App's Networking settings."
        >
            <DialogBody className="space-y-4">
                <InputFormField
                    control={form.control}
                    name="name"
                    label="Domain"
                    inputProps={{
                        placeholder: "example.com",
                        autoComplete: "off",
                        spellCheck: false,
                        className: "font-mono",
                    }}
                />
            </DialogBody>
            <DialogFormFooter onCancel={() => setIsOpen(false)} submitLabel="Add domain" />
        </ActionFormDialog>
    );
}

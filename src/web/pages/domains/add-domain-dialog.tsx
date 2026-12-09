import { zodResolver } from "@hookform/resolvers/zod";
import { IconPlus as Plus } from "@tabler/icons-react";
import { useState } from "react";
import { useForm } from "react-hook-form";
import { toast } from "sonner";
import { domainContracts } from "@/shared/contracts/app/domains";
import { type DomainCreateModel, domainCreateZodModel } from "@/shared/model/domain.model";
import { ActionFormDialog } from "@/web/components/custom/action-form-dialog";
import { ChoiceSelect } from "@/web/components/custom/choice-select";
import { DialogFormFooter } from "@/web/components/custom/dialog-form-footer";
import { InputFormField } from "@/web/components/custom/input-form-field";
import { LabeledFormField } from "@/web/components/custom/labeled-form-field";
import { Button } from "@/web/components/ui/button";
import { DialogBody } from "@/web/components/ui/dialog";
import { useApiForm } from "@/web/lib/api/use-api-form";

/** Adds a domain and the Compute its App domains point to, then opens it to show its DNS records. */
export function AddDomainDialog({ computes }: { computes: { id: string; name: string }[] }) {
    const [isOpen, setIsOpen] = useState(false);
    const defaults = { name: "", computeId: computes[0]?.id ?? null };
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
        >
            <DialogBody className="space-y-4">
                <InputFormField
                    control={form.control}
                    name="name"
                    label="Domain"
                    inputProps={{ placeholder: "example.com", autoComplete: "off" }}
                />
                {computes.length > 0 && (
                    <LabeledFormField
                        control={form.control}
                        name="computeId"
                        label="Compute"
                        render={({ field }) => (
                            <ChoiceSelect
                                value={field.value ?? undefined}
                                onValueChange={field.onChange}
                                formControl
                                options={computes.map(({ id, name }) => ({ value: id, label: name }))}
                            />
                        )}
                    />
                )}
            </DialogBody>
            <DialogFormFooter onCancel={() => setIsOpen(false)} submitLabel="Add domain" />
        </ActionFormDialog>
    );
}

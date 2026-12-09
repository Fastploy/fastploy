import type { FieldValues, Path, UseFormReturn } from "react-hook-form";
import { FormControl, FormField, FormItem, FormLabel } from "@/web/components/ui/form";
import { Checkbox } from "../ui/checkbox";

export default function CheckboxFormField<
    TFormType extends FieldValues,
    TTransformedValues extends FieldValues | undefined = TFormType,
>({
    form,
    label,
    name,
    disabled = false,
}: {
    form: UseFormReturn<TFormType, unknown, TTransformedValues>;
    label: string;
    name: Path<TFormType>;
    disabled?: boolean;
}) {
    return (
        <FormField
            control={form.control}
            name={name}
            render={({ field }) => (
                <FormItem className="flex-row items-center gap-3 rounded-lg border bg-card p-4">
                    <FormControl>
                        <Checkbox
                            disabled={disabled || field.disabled}
                            checked={field.value}
                            onCheckedChange={(checkboxState) => {
                                field.onChange(checkboxState === true);
                            }}
                        />
                    </FormControl>
                    <div className="space-y-1 leading-none">
                        <FormLabel>{label}</FormLabel>
                    </div>
                </FormItem>
            )}
        />
    );
}

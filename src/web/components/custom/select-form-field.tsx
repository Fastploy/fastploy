import type { FieldValues, Path, UseFormReturn } from "react-hook-form";
import { ChoiceSelect } from "@/web/components/custom/choice-select";
import { LabeledFormField } from "@/web/components/custom/labeled-form-field";

export default function SelectFormField<
    TFormType extends FieldValues,
    TTransformedValues extends FieldValues | undefined = TFormType,
>({
    form,
    label,
    name,
    values,
    placeholder,
    formDescription,
    onValueChange,
    disabled,
}: {
    form: UseFormReturn<TFormType, unknown, TTransformedValues>;
    label: string | React.ReactNode;
    name: Path<TFormType>;
    values: [string, string][];
    placeholder?: string;
    formDescription?: string | React.ReactNode;
    onValueChange?: (value: string) => void;
    disabled?: boolean;
}) {
    return (
        <LabeledFormField
            control={form.control}
            name={name}
            label={label}
            description={formDescription || undefined}
            render={({ field }) => (
                <ChoiceSelect
                    formControl
                    disabled={disabled || field.disabled}
                    onValueChange={(val) => {
                        if (!val) return;
                        field.onChange(val);
                        onValueChange?.(val);
                    }}
                    value={field.value == null ? "" : String(field.value)}
                    placeholder={placeholder}
                    options={values.map(([value, label]) => ({ value, label }))}
                />
            )}
        />
    );
}

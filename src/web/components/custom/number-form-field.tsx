import type { ComponentProps } from "react";
import type { FieldPath, FieldValues } from "react-hook-form";
import { FormControl } from "@/web/components/ui/form";
import { Input } from "@/web/components/ui/input";
import { LabeledFormField } from "./labeled-form-field";

export function NumberFormField<
    TValues extends FieldValues,
    TName extends FieldPath<TValues> = FieldPath<TValues>,
    TOutput = TValues,
>({
    min,
    max,
    ...props
}: Omit<ComponentProps<typeof LabeledFormField<TValues, TName, TOutput>>, "render"> & {
    min: number;
    max?: number;
}) {
    return (
        <LabeledFormField
            {...props}
            render={({ field }) => (
                <FormControl>
                    <Input
                        {...field}
                        type="number"
                        min={min}
                        max={max}
                        value={field.value ?? ""}
                        onChange={(event) =>
                            field.onChange(event.target.value === "" ? undefined : Number(event.target.value))
                        }
                    />
                </FormControl>
            )}
        />
    );
}

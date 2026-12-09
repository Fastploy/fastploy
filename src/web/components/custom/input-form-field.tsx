import type { ComponentProps } from "react";
import type { ControllerRenderProps, FieldPath, FieldValues } from "react-hook-form";
import { FormControl } from "@/web/components/ui/form";
import { Input } from "@/web/components/ui/input";
import { LabeledFormField } from "./labeled-form-field";

export function InputFormField<
    TValues extends FieldValues,
    TName extends FieldPath<TValues> = FieldPath<TValues>,
    TOutput = TValues,
>({
    inputProps,
    ...props
}: Omit<ComponentProps<typeof LabeledFormField<TValues, TName, TOutput>>, "render"> & {
    inputProps?:
        | ComponentProps<typeof Input>
        | ((field: ControllerRenderProps<TValues, TName>) => ComponentProps<typeof Input>);
}) {
    return (
        <LabeledFormField
            {...props}
            render={({ field }) => (
                <FormControl>
                    <Input
                        {...field}
                        value={field.value ?? ""}
                        {...(typeof inputProps === "function" ? inputProps(field) : inputProps)}
                    />
                </FormControl>
            )}
        />
    );
}

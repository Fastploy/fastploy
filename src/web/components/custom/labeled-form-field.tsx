import type { ComponentProps, ReactNode } from "react";
import type { ControllerProps, FieldPath, FieldValues } from "react-hook-form";
import { FormDescription, FormField, FormItem, FormLabel, FormMessage } from "@/web/components/ui/form";

type LabeledFormFieldProps<TValues extends FieldValues, TName extends FieldPath<TValues>, TOutput> = Omit<
    ControllerProps<TValues, TName, TOutput>,
    "render"
> & {
    label: ReactNode;
    description?: ReactNode;
    itemClassName?: string;
    labelProps?: ComponentProps<typeof FormLabel>;
    render: (props: Parameters<ControllerProps<TValues, TName, TOutput>["render"]>[0]) => ReactNode;
};

export function LabeledFormField<
    TValues extends FieldValues,
    TName extends FieldPath<TValues> = FieldPath<TValues>,
    TOutput = TValues,
>({ label, description, itemClassName, labelProps, render, ...props }: LabeledFormFieldProps<TValues, TName, TOutput>) {
    return (
        <FormField
            {...props}
            render={(field) => (
                <FormItem className={itemClassName}>
                    <FormLabel {...labelProps}>{label}</FormLabel>
                    {render(field)}
                    {description !== undefined && <FormDescription>{description}</FormDescription>}
                    <FormMessage />
                </FormItem>
            )}
        />
    );
}

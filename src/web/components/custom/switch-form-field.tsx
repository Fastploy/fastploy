import type { ReactNode } from "react";
import type { Control, FieldPath, FieldValues } from "react-hook-form";
import { FormControl, FormDescription, FormField, FormItem, FormLabel } from "@/web/components/ui/form";
import { Switch } from "@/web/components/ui/switch";

/**
 * An on/off setting: its name and what it does on the left, the switch on the right, in one
 * bordered row. The one shape every form and dialog uses for a boolean.
 */
export function SwitchFormField<TValues extends FieldValues, TName extends FieldPath<TValues>, TOutput = TValues>({
    control,
    name,
    label,
    description,
    disabled,
}: {
    control: Control<TValues, unknown, TOutput>;
    name: TName;
    label: ReactNode;
    description?: ReactNode;
    disabled?: boolean;
}) {
    return (
        <FormField
            control={control}
            name={name}
            render={({ field }) => (
                <FormItem className="flex-row items-center justify-between gap-6 rounded-lg border bg-card p-4">
                    <div className="min-w-0 space-y-1">
                        <FormLabel>{label}</FormLabel>
                        {description && <FormDescription>{description}</FormDescription>}
                    </div>
                    <FormControl>
                        <Switch
                            checked={!!field.value}
                            onCheckedChange={field.onChange}
                            disabled={disabled || field.disabled}
                        />
                    </FormControl>
                </FormItem>
            )}
        />
    );
}

import type { ReactNode } from "react";
import type { Control, FieldPath, FieldValues } from "react-hook-form";
import { FormControl, FormDescription, FormField, FormItem, FormLabel, FormMessage } from "@/web/components/ui/form";
import { HelpHint } from "@/web/components/ui/help-hint";
import { Switch } from "@/web/components/ui/switch";
import { FileMark } from "../managed-by-file";

/**
 * A field label with an optional "?" and, for the fields in `file`, the fastploy.yaml mark after it. Both sit
 * outside the label so they never become part of the control's name. Use inside a `FormItem`.
 */
export function FieldLabel({
    children,
    hint,
    file,
    hidden = false,
}: {
    children: ReactNode;
    hint?: ReactNode;
    file?: string[];
    /** Named only for assistive technology, where the card's title already says it, as Branch's does. */
    hidden?: boolean;
}) {
    if (hidden)
        return (
            <>
                <FormLabel className="sr-only">{children}</FormLabel>
                {file && <FileMark fields={file} />}
            </>
        );
    return (
        <div className="flex min-w-0 items-center gap-2">
            <FormLabel>{children}</FormLabel>
            {hint && <HelpHint>{hint}</HelpHint>}
            {file && <FileMark fields={file} />}
        </div>
    );
}

/** An on/off setting in the shape of `SwitchFormField`, with room for a hint and the fastploy.yaml mark. */
export function SwitchField<TValues extends FieldValues, TName extends FieldPath<TValues>, TOutput = TValues>({
    control,
    name,
    label,
    hint,
    file,
    description,
    disabled,
}: {
    control: Control<TValues, unknown, TOutput>;
    name: TName;
    label: ReactNode;
    hint?: ReactNode;
    file?: string[];
    description?: ReactNode;
    disabled?: boolean;
}) {
    return (
        <FormField
            control={control}
            name={name}
            render={({ field }) => (
                <FormItem className="flex-row items-center justify-between gap-6">
                    <div className="min-w-0 space-y-1">
                        <FieldLabel hint={hint} file={file}>
                            {label}
                        </FieldLabel>
                        {description && <FormDescription>{description}</FormDescription>}
                        <FormMessage />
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

/**
 * One part of a settings section with a heading of its own, such as Public networking under Networking. `mergeHeading`
 * says it holds one card named like it, which then drops its own title (globals.css), so the name shows once.
 */
export function Subsection({
    title,
    accessory,
    mergeHeading = false,
    children,
}: {
    title: string;
    accessory?: ReactNode;
    mergeHeading?: boolean;
    children: ReactNode;
}) {
    return (
        <div className="relative space-y-4" data-merge-heading={mergeHeading || undefined}>
            <h3 className="flex items-center gap-2 text-heading-14" data-settings-heading={mergeHeading || undefined}>
                {title}
                {accessory}
            </h3>
            {children}
        </div>
    );
}

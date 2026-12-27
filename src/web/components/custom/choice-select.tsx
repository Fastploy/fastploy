import type { ComponentProps, ReactNode } from "react";
import { FormControl } from "@/web/components/ui/form";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/web/components/ui/select";

export function ChoiceSelect({
    options,
    placeholder,
    triggerProps,
    formControl = false,
    ...props
}: ComponentProps<typeof Select> & {
    options: readonly { value: string; label: ReactNode; disabled?: boolean }[];
    placeholder?: string;
    triggerProps?: ComponentProps<typeof SelectTrigger>;
    formControl?: boolean;
}) {
    // Radix fills the value in from the open list after hydration; naming it here keeps the
    // server-rendered trigger from showing an empty box.
    const selected = options.find(({ value }) => value === (props.value ?? props.defaultValue))?.label;
    const trigger = (
        <SelectTrigger {...triggerProps}>
            <SelectValue placeholder={placeholder}>{selected}</SelectValue>
        </SelectTrigger>
    );
    return (
        <Select {...props}>
            {formControl ? <FormControl>{trigger}</FormControl> : trigger}
            <SelectContent>
                {options.map(({ value, label, disabled }) => (
                    <SelectItem key={value} value={value} disabled={disabled}>
                        {label}
                    </SelectItem>
                ))}
            </SelectContent>
        </Select>
    );
}

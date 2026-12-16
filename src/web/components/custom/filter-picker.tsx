import * as SelectPrimitive from "@radix-ui/react-select";
import { IconSelector } from "@tabler/icons-react";
import type { ReactNode } from "react";
import { Select, SelectContent, SelectItem } from "@/web/components/ui/select";
import { cn } from "@/web/lib/utils/utils";

export type FilterChoice = { value: string; label: string; icon?: ReactNode; meta?: ReactNode };

/**
 * A list filter as the design's `.picker`: what it filters on in quiet ink, then the choice, then the selector glyph.
 * The menu is the product's select, so typing jumps to a choice and the keyboard works as in any select.
 */
export function FilterPicker({
    label,
    value,
    choices,
    onChange,
    className,
}: {
    /** What it filters, such as "Project"; also the trigger's accessible name. */
    label: string;
    value: string;
    choices: readonly FilterChoice[];
    onChange: (value: string) => void;
    className?: string;
}) {
    const chosen = choices.find((choice) => choice.value === value) ?? choices[0];
    return (
        <Select value={value} onValueChange={onChange}>
            <SelectPrimitive.Trigger aria-label={label} className={cn("picker focus-visible:focus-ring", className)}>
                <span className="picker-label" aria-hidden>
                    {label}
                </span>
                <span className="picker-value">{chosen?.label}</span>
                <IconSelector aria-hidden />
            </SelectPrimitive.Trigger>
            <SelectContent className="min-w-48">
                {choices.map((choice) => (
                    <SelectItem key={choice.value} value={choice.value}>
                        <span className="flex min-w-0 items-center gap-2">
                            {choice.icon}
                            <span className="truncate">{choice.label}</span>
                            {choice.meta !== undefined && <span className="meta">{choice.meta}</span>}
                        </span>
                    </SelectItem>
                ))}
            </SelectContent>
        </Select>
    );
}

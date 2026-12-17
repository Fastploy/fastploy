import * as SelectPrimitive from "@radix-ui/react-select";
import { IconSelector } from "@tabler/icons-react";
import { Select, SelectContent, SelectItem } from "@/web/components/ui/select";

export type FilterChoice = { value: string; label: string };

/** Choices under a heading, such as one Project's Environments. */
export type FilterGroup = { id: string; group: string; choices: readonly FilterChoice[] };

const isGroup = (entry: FilterChoice | FilterGroup): entry is FilterGroup => "group" in entry;

/**
 * A list filter as the design's `.picker`: what it filters on in quiet ink, then the choice, then the selector glyph.
 * The menu is the product's select, so typing jumps to a choice and the keyboard works as in any select; grouped
 * choices show under their heading.
 */
export function FilterPicker({
    label,
    value,
    choices,
    onChange,
    hideLabel = false,
}: {
    /** What it filters, such as "Project"; with the choice, the trigger's accessible name. */
    label: string;
    /** Shows only the choice, where the row around it already says what it picks. */
    hideLabel?: boolean;
    value: string;
    choices: readonly (FilterChoice | FilterGroup)[];
    onChange: (value: string) => void;
}) {
    const flat = choices.flatMap((entry) => (isGroup(entry) ? entry.choices : [entry]));
    const chosen = flat.find((choice) => choice.value === value) ?? flat[0];
    return (
        <Select value={value} onValueChange={onChange}>
            <SelectPrimitive.Trigger
                aria-label={chosen ? `${label}: ${chosen.label}` : label}
                className="picker focus-visible:focus-ring"
            >
                {!hideLabel && (
                    <span className="picker-label" aria-hidden>
                        {label}
                    </span>
                )}
                <span className="picker-value">{chosen?.label}</span>
                <IconSelector aria-hidden />
            </SelectPrimitive.Trigger>
            <SelectContent className="min-w-48">
                {choices.map((entry) =>
                    isGroup(entry) ? (
                        <SelectPrimitive.Group key={entry.id}>
                            <SelectPrimitive.Label className="menu-label">{entry.group}</SelectPrimitive.Label>
                            {entry.choices.map((choice) => (
                                <SelectItem key={choice.value} value={choice.value}>
                                    {choice.label}
                                </SelectItem>
                            ))}
                        </SelectPrimitive.Group>
                    ) : (
                        <SelectItem key={entry.value} value={entry.value}>
                            {entry.label}
                        </SelectItem>
                    ),
                )}
            </SelectContent>
        </Select>
    );
}

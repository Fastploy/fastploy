import * as SelectPrimitive from "@radix-ui/react-select";
import { IconCheck, IconChevronDown, IconSelector } from "@tabler/icons-react";
import { useState } from "react";
import {
    Command,
    CommandEmpty,
    CommandGroup,
    CommandInput,
    CommandItem,
    CommandList,
} from "@/web/components/ui/command";
import { Popover, PopoverContent, PopoverTrigger } from "@/web/components/ui/popover";
import { Select, SelectContent, SelectItem } from "@/web/components/ui/select";
import { cn } from "@/web/lib/utils/utils";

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
    chevron = false,
}: {
    /** What it filters, such as "Project"; with the choice, the trigger's accessible name. */
    label: string;
    /** Shows only the choice, where the row around it already says what it picks. */
    hideLabel?: boolean;
    /** Draws a chevron for the selector glyph, as the Platform console's list filters do (console.js `list`). */
    chevron?: boolean;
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
                {chevron ? <IconChevronDown aria-hidden /> : <IconSelector aria-hidden />}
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

/**
 * A `FilterPicker` for a long list, such as the time zones: the same trigger, and a search over its choices in the
 * menu, as the product's searchable select has.
 */
export function SearchPicker({
    label,
    value,
    choices,
    onChange,
    searchLabel,
}: {
    label: string;
    value: string;
    choices: readonly FilterChoice[];
    onChange: (value: string) => void;
    /** The search field's placeholder, such as "Search time zones". */
    searchLabel: string;
}) {
    const [open, setOpen] = useState(false);
    const chosen = choices.find((choice) => choice.value === value);
    return (
        <Popover open={open} onOpenChange={setOpen}>
            <PopoverTrigger
                aria-label={`${label}: ${chosen?.label ?? value}`}
                className="picker focus-visible:focus-ring"
            >
                <span className="picker-label" aria-hidden>
                    {label}
                </span>
                <span className="picker-value">{chosen?.label ?? value}</span>
                <IconSelector aria-hidden />
            </PopoverTrigger>
            <PopoverContent align="start" className="w-64 p-0">
                <Command>
                    <CommandInput placeholder={searchLabel} />
                    <CommandList>
                        <CommandEmpty>Nothing matches.</CommandEmpty>
                        <CommandGroup>
                            {choices.map((choice) => (
                                <CommandItem
                                    key={choice.value}
                                    value={choice.label}
                                    onSelect={() => {
                                        onChange(choice.value);
                                        setOpen(false);
                                    }}
                                >
                                    <span className="truncate">{choice.label}</span>
                                    <IconCheck
                                        aria-hidden
                                        className={cn("ml-auto size-4", choice.value !== value && "invisible")}
                                    />
                                </CommandItem>
                            ))}
                        </CommandGroup>
                    </CommandList>
                </Command>
            </PopoverContent>
        </Popover>
    );
}

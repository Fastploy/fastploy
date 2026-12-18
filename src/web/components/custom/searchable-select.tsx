import { IconCheck as Check, IconChevronDown as ChevronDown } from "@tabler/icons-react";
import * as React from "react";
import {
    Command,
    CommandEmpty,
    CommandGroup,
    CommandInput,
    CommandItem,
    CommandList,
} from "@/web/components/ui/command";
import { Popover, PopoverContent, PopoverTrigger } from "@/web/components/ui/popover";
import { cn } from "@/web/lib/utils/utils";

type SearchableSelectItem = {
    value: string;
    label: string;
    icon?: React.ReactNode;
};

export function SearchableSelect({
    value,
    items,
    placeholder,
    searchPlaceholder = "Search…",
    emptyMessage = "No results found.",
    disabled,
    onChange,
    searchThreshold = 7,
    className,
    ...control
}: {
    value: string;
    items: SearchableSelectItem[];
    placeholder: string;
    searchPlaceholder?: string;
    emptyMessage?: string;
    disabled?: boolean;
    onChange: (value: string) => void;
    searchThreshold?: number;
    className?: string;
    /** What a form's `FormControl` gives its control, so the field's label names the trigger. */
    id?: string;
    "aria-describedby"?: string;
    "aria-invalid"?: boolean;
}) {
    const [open, setOpen] = React.useState(false);
    const selected = items.find((item) => item.value === value);

    return (
        <Popover open={open} onOpenChange={setOpen}>
            <PopoverTrigger
                {...control}
                disabled={disabled}
                className={cn(
                    "flex h-[var(--control-height)] w-full items-center justify-between gap-2 rounded-field border border-input bg-input-surface px-3 text-sm transition-colors duration-fast focus:outline-none focus-visible:border-ring focus-visible:ring-1 focus-visible:ring-ring disabled:cursor-not-allowed disabled:opacity-50",
                    className,
                )}
            >
                <span className={cn("flex min-w-0 items-center gap-2", !selected && "text-tertiary")}>
                    {selected?.icon}
                    <span className="truncate">{selected?.label ?? placeholder}</span>
                </span>
                <ChevronDown className="size-4 shrink-0 opacity-50" />
            </PopoverTrigger>
            <PopoverContent align="start" className="w-(--radix-popover-trigger-width) min-w-0 max-w-none p-0">
                <Command>
                    {items.length >= searchThreshold && <CommandInput placeholder={searchPlaceholder} />}
                    <CommandList>
                        <CommandEmpty>{emptyMessage}</CommandEmpty>
                        <CommandGroup>
                            {items.map((item) => (
                                <CommandItem
                                    key={item.value}
                                    value={item.label}
                                    className="cursor-pointer"
                                    onSelect={() => {
                                        onChange(item.value);
                                        setOpen(false);
                                    }}
                                >
                                    {item.icon}
                                    <span className="truncate">{item.label}</span>
                                    <Check
                                        className={cn(
                                            "ml-auto size-4 shrink-0",
                                            item.value === value ? "opacity-100" : "opacity-0",
                                        )}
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

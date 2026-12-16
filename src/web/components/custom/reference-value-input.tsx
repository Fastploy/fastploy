import { type KeyboardEvent, useId, useRef, useState } from "react";
import { Popover, PopoverAnchor, PopoverContent } from "@/web/components/ui/popover";
import { Textarea } from "@/web/components/ui/textarea";
import { cn } from "@/web/lib/utils/utils";
import {
    insertReference,
    matchingReferences,
    type ReferenceOption,
    referenceQuery,
} from "./reference-suggestions.utils";

/** The reference being typed; its options come from the references at each render, which may arrive after it. */
type Suggestions = { start: number; caret: number; query: string; active: number };

/**
 * A variable's value that suggests reference variables once `${{` is typed: arrow keys pick one, Enter or Tab puts it
 * in, Escape closes the list. The list is a combobox's listbox, so focus stays in the field; it opens in a popover, as a
 * table or card around the field would clip it.
 */
export function ReferenceValueInput({
    value,
    onChange,
    references,
    className,
    ...props
}: {
    value: string;
    onChange: (value: string) => void;
    references: ReferenceOption[];
    className?: string;
    "aria-label": string;
    placeholder?: string;
    autoFocus?: boolean;
    onBlur?: () => void;
}) {
    const listId = useId();
    const fieldRef = useRef<HTMLTextAreaElement>(null);
    const [suggestions, setSuggestions] = useState<Suggestions>();
    const options = suggestions ? matchingReferences(references, suggestions.query) : [];
    const open = options.length > 0;

    const suggest = (text: string, caret: number) => {
        const typed = referenceQuery(text, caret);
        setSuggestions(typed && { ...typed, caret, active: 0 });
    };

    const choose = (option: ReferenceOption) => {
        if (!suggestions) return;
        const next = insertReference(value, suggestions.start, suggestions.caret, option);
        onChange(next.text);
        setSuggestions(undefined);
        requestAnimationFrame(() => fieldRef.current?.setSelectionRange(next.caret, next.caret));
    };

    const onKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
        if (!suggestions || !open) return;
        const count = options.length;
        const moves: Record<string, number> = { ArrowDown: 1, ArrowUp: count - 1 };
        if (event.key in moves) {
            event.preventDefault();
            setSuggestions({ ...suggestions, active: (suggestions.active + (moves[event.key] ?? 0)) % count });
        } else if (event.key === "Enter" || event.key === "Tab") {
            event.preventDefault();
            const option = options[suggestions.active];
            if (option) choose(option);
        } else if (event.key === "Escape") {
            event.preventDefault();
            setSuggestions(undefined);
        }
    };

    return (
        <Popover open={open}>
            <PopoverAnchor asChild>
                <Textarea
                    {...props}
                    ref={fieldRef}
                    rows={1}
                    value={value}
                    role="combobox"
                    aria-expanded={open}
                    aria-controls={open ? listId : undefined}
                    aria-autocomplete="list"
                    aria-activedescendant={open ? `${listId}-${suggestions?.active}` : undefined}
                    spellCheck={false}
                    className={cn("min-h-0 resize-none font-mono [field-sizing:content]", className)}
                    onChange={(event) => {
                        onChange(event.target.value);
                        suggest(event.target.value, event.target.selectionStart);
                    }}
                    onKeyDown={onKeyDown}
                    onBlur={() => {
                        setSuggestions(undefined);
                        props.onBlur?.();
                    }}
                />
            </PopoverAnchor>
            {open && suggestions && (
                <PopoverContent
                    id={listId}
                    role="listbox"
                    aria-label="Reference variables"
                    align="start"
                    onOpenAutoFocus={(event) => event.preventDefault()}
                    onCloseAutoFocus={(event) => event.preventDefault()}
                    className="w-(--radix-popover-trigger-width) min-w-0 max-w-none p-1"
                >
                    {options.map((option, index) => (
                        <div
                            key={`${option.service}.${option.name}`}
                            id={`${listId}-${index}`}
                            role="option"
                            tabIndex={-1}
                            aria-selected={index === suggestions.active}
                            // On press, not on click: focus stays in the field, whose blur would close the list first.
                            onMouseDown={(event) => {
                                event.preventDefault();
                                choose(option);
                            }}
                            className={cn(
                                "flex cursor-pointer items-center justify-between gap-3 rounded-sm px-2 py-1 text-copy-13",
                                index === suggestions.active && "bg-surface-active",
                            )}
                        >
                            <span className="truncate font-mono">
                                {option.service}.{option.name}
                            </span>
                            {option.detail && (
                                <span className="shrink-0 text-label-12 text-muted-foreground">{option.detail}</span>
                            )}
                        </div>
                    ))}
                </PopoverContent>
            )}
        </Popover>
    );
}

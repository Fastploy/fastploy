import { IconSearchFilled } from "@tabler/icons-react";
import { type KeyboardEvent, type RefObject, useRef, useState } from "react";

/** Past this many choices a menu gets its filter, as the design's menus do: a shorter list is faster to scan. */
const FILTER_FROM = 7;

/**
 * A dropdown menu's filter: whether the menu has one for this many choices, what it matches, and the handlers that
 * clear it as the menu opens and keep typing in it while focus moves around the rows.
 */
export function useMenuFilter(count: number) {
    const [text, setText] = useState("");
    const input = useRef<HTMLInputElement>(null);
    const filtering = count > FILTER_FROM;
    const query = text.trim().toLowerCase();
    return {
        filtering,
        text,
        setText,
        input,
        /** Whether a choice named so shows. */
        matches: (name: string) => name.toLowerCase().includes(query),
        onOpenChange: (open: boolean) => {
            setText("");
            // The filter takes the keys first, once the menu has placed its own focus.
            if (open && filtering) window.requestAnimationFrame(() => input.current?.focus());
        },
        /** A letter typed on a row goes to the filter. */
        onKeyDownCapture: filtering
            ? (event: KeyboardEvent<HTMLDivElement>) => {
                  if (!input.current || event.target === input.current) return;
                  if (event.key.length !== 1 || event.metaKey || event.ctrlKey) return;
                  input.current.focus();
              }
            : undefined,
    };
}

/** In the filter, ↓ moves to the first result and Escape closes the menu; every other key stays with the text. */
function leaveFilter(event: KeyboardEvent<HTMLInputElement>) {
    if (event.key === "Escape" || event.key === "Tab") return;
    event.stopPropagation();
    if (event.key !== "ArrowDown") return;
    event.preventDefault();
    event.currentTarget.closest('[role="menu"]')?.querySelector<HTMLElement>('[role^="menuitem"]')?.focus();
}

/** The filter field at the top of a menu that has one. */
export function MenuFilterField({
    filter,
    placeholder,
}: {
    filter: {
        filtering: boolean;
        text: string;
        setText: (text: string) => void;
        input: RefObject<HTMLInputElement | null>;
    };
    placeholder: string;
}) {
    if (!filter.filtering) return null;
    return (
        <div className="menu-search">
            <IconSearchFilled aria-hidden="true" className="size-3.5" />
            <input
                ref={filter.input}
                value={filter.text}
                onChange={(event) => filter.setText(event.target.value)}
                onKeyDown={leaveFilter}
                placeholder={placeholder}
                aria-label={placeholder}
            />
        </div>
    );
}

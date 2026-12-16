import { IconChevronDown } from "@tabler/icons-react";
import { type ReactNode, useState } from "react";
import { cn } from "@/web/lib/utils/utils";

/**
 * A list's first rows, and the design's `.more-row` for the rest: "Show all 7 Servers", then "Show fewer". Folding
 * away a single row saves nothing, so the list folds only when two or more would hide.
 */
export function MoreRows({
    rows,
    limit,
    noun,
    open: kept,
    onToggle,
}: {
    rows: ReactNode[];
    limit: number;
    noun?: string;
    /** Set with `onToggle` when the page keeps whether the list is open, so it outlives the list. */
    open?: boolean;
    onToggle?: () => void;
}) {
    const [own, setOwn] = useState(false);
    const open = kept ?? own;
    if (rows.length <= limit + 1) return rows;
    return (
        <>
            {open ? rows : rows.slice(0, limit)}
            <div className={cn("more-row", open && "open")}>
                <button
                    type="button"
                    className="focus-visible:focus-ring-inset"
                    aria-expanded={open}
                    onClick={onToggle ?? (() => setOwn(!own))}
                >
                    <IconChevronDown aria-hidden="true" />
                    <span>{open ? "Show fewer" : `Show all ${rows.length}${noun ? ` ${noun}` : ""}`}</span>
                </button>
            </div>
        </>
    );
}

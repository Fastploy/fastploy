import { IconChevronDown } from "@tabler/icons-react";
import { type ReactNode, useState } from "react";
import { Button } from "@/web/components/ui/button";
import { Loader } from "@/web/components/ui/loader";
import { foldsAt, LOAD_MORE_STEP } from "@/web/lib/utils/list-limit.utils";
import { cn } from "@/web/lib/utils/utils";

/*
 * The design's two rules for lists that grow ("When things grow", DESIGN.md), the only ones the dashboard uses:
 * - a list where it sits (a card, a panel tab, a section of a page) shows its first rows, then "Show all 12" opens
 *   the rest in place (`useShowAll`, `MoreRows`);
 * - a list that is the page shows about 25 rows, then a foot with "Showing 25 of 312" and Load more (`useLoadMore`,
 *   `ListFoot`).
 */

/** The design's `.more-row` button: "Show all 7 Servers", then "Show fewer". */
export function ShowAllButton({
    open,
    total,
    noun,
    onToggle,
}: {
    open: boolean;
    total: number;
    noun?: string;
    onToggle: () => void;
}) {
    return (
        <button type="button" className="focus-visible:focus-ring-inset" aria-expanded={open} onClick={onToggle}>
            <IconChevronDown aria-hidden="true" />
            <span>{open ? "Show fewer" : `Show all ${total}${noun ? ` ${noun}` : ""}`}</span>
        </button>
    );
}

/** A list where it sits: its first `limit` items, and the row that shows the rest in place. */
export function useShowAll<T>(items: readonly T[], { limit, noun }: { limit: number; noun?: string }) {
    const [open, setOpen] = useState(false);
    const folds = foldsAt(items.length, limit);
    const shown = !folds || open;
    return {
        items: shown ? items : items.slice(0, limit),
        more: folds ? (
            <div className={cn("more-row", shown && "open")}>
                <ShowAllButton open={shown} total={items.length} noun={noun} onToggle={() => setOpen(!open)} />
            </div>
        ) : null,
    };
}

/** `useShowAll` for rows already drawn, such as a card's Servers. */
export function MoreRows({
    rows,
    limit,
    noun,
    open: kept,
    onToggle,
    item = false,
}: {
    rows: ReactNode[];
    limit: number;
    noun?: string;
    /** The rows are a list's items, so the button's row is one too. */
    item?: boolean;
    /** Set with `onToggle` when the page keeps whether the list is open, so it outlives the list. */
    open?: boolean;
    onToggle?: () => void;
}) {
    const [own, setOwn] = useState(false);
    const open = kept ?? own;
    if (!foldsAt(rows.length, limit)) return rows;
    const Row = item ? "li" : "div";
    return (
        <>
            {open ? rows : rows.slice(0, limit)}
            <Row className={cn("more-row", open && "open")}>
                <ShowAllButton
                    open={open}
                    total={rows.length}
                    noun={noun}
                    onToggle={onToggle ?? (() => setOwn(!own))}
                />
            </Row>
        </>
    );
}

/** The foot of a full-page list: how many it shows of how many, and Load more while there are more. */
export function ListFoot({
    shown,
    total,
    noun,
    loading = false,
    onMore,
}: {
    shown: number;
    /** What the list counts when it isn't its rows, such as "days". */
    noun?: string;
    /** Unknown while the server still has pages to send. */
    total?: number;
    loading?: boolean;
    /** None once every row shows. */
    onMore?: () => void;
}) {
    return (
        <div className="list-foot">
            <span>
                {total === undefined ? `Showing ${shown}` : `Showing ${shown} of ${total}`}
                {noun && ` ${noun}`}
            </span>
            <span className="grow" />
            {onMore && (
                <Button size="sm" variant="outline" disabled={loading} onClick={onMore}>
                    {loading ? (
                        <>
                            <Loader size="sm" /> Loading
                        </>
                    ) : (
                        "Load more"
                    )}
                </Button>
            )}
        </div>
    );
}

/**
 * A list that is the page: its first `step` items, and the foot that adds as many again. `reveal` names an item to
 * keep in view, such as the one a link opened; the list grows to it.
 */
export function useLoadMore<T>(
    items: readonly T[],
    { step = LOAD_MORE_STEP, noun, reveal }: { step?: number; noun?: string; reveal?: (item: T) => boolean } = {},
) {
    const [count, setCount] = useState(step);
    const revealIndex = reveal ? items.findIndex(reveal) : -1;
    const shown = Math.max(count, Math.ceil((revealIndex + 1) / step) * step);
    const page = items.slice(0, shown);
    return {
        items: page,
        foot:
            items.length > shown ? (
                <ListFoot shown={page.length} total={items.length} noun={noun} onMore={() => setCount(shown + step)} />
            ) : null,
    };
}

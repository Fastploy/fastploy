import { type KeyboardEvent, useState } from "react";
import type { AlertRow } from "@/shared/contracts/app/alerts";
import { alertKindLabels, splitDetail } from "@/shared/model/alert.model";
import { RelativeTime } from "@/web/components/custom/relative-time";
import { Button } from "@/web/components/ui/button";
import { cn } from "@/web/lib/utils/utils";
import { AlertGlyph } from "./alert-detail";
import { isRowRead, splitSubject } from "./alerts.utils";

/** A queue shows this many rows, then a button for the next as many. */
const QUEUE_PAGE = 25;

/**
 * One of the Alerts page's two queues: each row the Alert's kind and subject, where the subject lives, and when; an
 * unread open one has a dot. Choosing a row shows it beside the queue (on a phone, in its place). Up and Down move
 * between rows.
 */
export function AlertQueue({
    rows,
    label,
    selectedId,
    onSelect,
    emptyNote,
}: {
    rows: AlertRow[][];
    label: string;
    selectedId?: string;
    /** A click opens the Alert as a step back can undo; the arrow keys only move along. */
    onSelect: (id: string, how: "click" | "key") => void;
    emptyNote: string;
}) {
    const [shown, setShown] = useState(QUEUE_PAGE);
    if (rows.length === 0) return <p className="a-list-note">{emptyNote}</p>;
    const page = rows.slice(0, shown);
    const move = (event: KeyboardEvent<HTMLButtonElement>, index: number) => {
        const step = event.key === "ArrowDown" ? 1 : event.key === "ArrowUp" ? -1 : 0;
        const next = page[index + step];
        if (!step || !next) return;
        event.preventDefault();
        onSelect(next[0].id, "key");
        const list = event.currentTarget.closest("ul");
        list?.querySelectorAll<HTMLButtonElement>(".a-item")[index + step]?.focus();
    };
    return (
        <>
            <ul className="a-rows" aria-label={label}>
                {page.map((row, index) => (
                    <li key={row[0].id}>
                        <QueueItem
                            row={row}
                            selected={row.some(({ id }) => id === selectedId)}
                            onSelect={() => onSelect(row[0].id, "click")}
                            onKeyDown={(event) => move(event, index)}
                        />
                    </li>
                ))}
            </ul>
            {rows.length > QUEUE_PAGE && (
                <div className="list-foot">
                    <span>
                        {rows.length > page.length ? `Showing ${page.length} of ${rows.length}` : `All ${rows.length}`}
                    </span>
                    <span className="grow" />
                    {rows.length > page.length && (
                        <Button size="sm" variant="outline" onClick={() => setShown(shown + QUEUE_PAGE)}>
                            Load more
                        </Button>
                    )}
                </div>
            )}
        </>
    );
}

function QueueItem({
    row,
    selected,
    onSelect,
    onKeyDown,
}: {
    row: AlertRow[];
    selected: boolean;
    onSelect: () => void;
    onKeyDown: (event: KeyboardEvent<HTMLButtonElement>) => void;
}) {
    const [alert] = row;
    const subject = splitSubject(alert);
    const resolved = Boolean(alert.resolvedAt);
    const read = isRowRead(row);
    return (
        <button
            type="button"
            className={cn("a-item focus-visible:focus-ring", resolved ? "resolved" : read && "read")}
            aria-current={selected || undefined}
            data-alert-id={alert.id}
            onClick={onSelect}
            onKeyDown={onKeyDown}
        >
            <AlertGlyph row={row} quiet={resolved || read} />
            <span className="a-t truncate">
                {alertKindLabels[alert.kind]} <span className="subj">· {subject.name}</span>
            </span>
            <span className="time">
                {!resolved && !read && <span className="unread" role="img" aria-label="Unread" />}
                <RelativeTime at={alert.resolvedAt ?? alert.openedAt} short />
            </span>
            <span className="a-m truncate">{subject.where ?? splitDetail(alert.detail).summary}</span>
        </button>
    );
}

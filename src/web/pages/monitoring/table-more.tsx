import { IconChevronDown } from "@tabler/icons-react";
import { cn } from "@/web/lib/utils/utils";
import type { RowLimit } from "./monitoring-tables.utils";

/** The design's `.more-row` as a table's last row: "Show all 17 Apps", then "Show fewer". */
export function TableMore({ limit, noun, columns }: { limit: RowLimit; noun: string; columns: number }) {
    if (!limit.folds) return null;
    return (
        <tr className={cn("more-row", limit.open && "open")}>
            <td colSpan={columns}>
                <button
                    type="button"
                    className="focus-visible:focus-ring-inset"
                    aria-expanded={limit.open}
                    onClick={limit.toggle}
                >
                    <IconChevronDown aria-hidden="true" />
                    <span>{limit.open ? "Show fewer" : `Show all ${limit.total} ${noun}`}</span>
                </button>
            </td>
        </tr>
    );
}

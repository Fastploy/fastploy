import { ShowAllButton } from "@/web/components/custom/list-limit";
import { cn } from "@/web/lib/utils/utils";
import type { RowLimit } from "./monitoring-tables.utils";

/** The design's `.more-row` as a table's last row: "Show all 17 Apps", then "Show fewer". */
export function TableMore({ limit, noun, columns }: { limit: RowLimit; noun: string; columns: number }) {
    if (!limit.folds) return null;
    return (
        <tr className={cn("more-row", limit.open && "open")}>
            <td colSpan={columns}>
                <ShowAllButton open={limit.open} total={limit.total} noun={noun} onToggle={limit.toggle} />
            </td>
        </tr>
    );
}

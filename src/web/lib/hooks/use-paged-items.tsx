import { useState } from "react";
import { Pager } from "@/web/components/ui/pagination";
import { GRID_PAGE_SIZES, LIST_PAGE_SIZES, pageOf } from "@/web/lib/utils/pagination.utils";

/**
 * Pages a list that is not a `SimpleDataTable`, with the same pager and page sizes. The pager is null
 * while everything fits on one page. `reveal` names an item to keep in view, such as the Deployment a
 * link opened: whenever it changes, the list turns to its page.
 */
export function usePagedItems<T>(
    items: readonly T[],
    { grid = false, reveal }: { grid?: boolean; reveal?: (item: T) => boolean } = {},
) {
    const pageSizes = grid ? GRID_PAGE_SIZES : LIST_PAGE_SIZES;
    const [pageSize, setPageSize] = useState<number>(pageSizes[0]);
    const [pageIndex, setPageIndex] = useState(0);
    const revealIndex = reveal ? items.findIndex(reveal) : -1;
    const revealPage = revealIndex < 0 ? undefined : Math.floor(revealIndex / pageSize);
    const [revealedPage, setRevealedPage] = useState<number>();
    if (revealPage !== revealedPage) {
        setRevealedPage(revealPage);
        if (revealPage !== undefined) setPageIndex(revealPage);
    }
    const page = pageOf(items, pageIndex, pageSize);
    const pager =
        items.length > pageSize ? (
            <div className="mt-3">
                <Pager
                    pageIndex={page.pageIndex}
                    pageCount={page.pageCount}
                    pageSize={pageSize}
                    pageSizes={pageSizes}
                    onPageIndexChange={setPageIndex}
                    onPageSizeChange={(size) => {
                        setPageSize(size);
                        setPageIndex(0);
                    }}
                />
            </div>
        ) : null;
    return { items: page.items, pager };
}

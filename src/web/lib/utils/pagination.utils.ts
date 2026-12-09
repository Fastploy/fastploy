/**
 * Every list and table pages at the same size, so moving between pages never changes how much a list
 * shows. A grid of cards pages at 12, which fills rows of 2, 3 or 4 cards.
 */
export const LIST_PAGE_SIZE = 10;
export const LIST_PAGE_SIZES = [10, 20, 30, 40, 50, 100] as const;
export const GRID_PAGE_SIZES = [12, 24, 48, 96] as const;

/** A summary of a list on another page, such as on Overview, shows this many rows and links to the list. */
export const SUMMARY_ROWS = 5;

/** One page of `items`; an index past the last page, after the list shrank, shows the last page. */
export function pageOf<T>(items: readonly T[], pageIndex: number, pageSize: number) {
    const pageCount = Math.max(1, Math.ceil(items.length / pageSize));
    const index = Math.min(pageIndex, pageCount - 1);
    return { items: items.slice(index * pageSize, (index + 1) * pageSize), pageIndex: index, pageCount };
}

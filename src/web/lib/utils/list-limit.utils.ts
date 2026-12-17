/** The design's list limits (list-limit.tsx draws them). */

/** A summary of a list on another page, such as on Overview, shows this many rows and links to the list. */
export const SUMMARY_ROWS = 5;

/** A full-page list shows this many rows and Load more adds as many; a list read in pages reads this many at a time. */
export const LOAD_MORE_STEP = 25;
/** A grid of cards adds rows of 2, 3 or 4 whole. */
export const LOAD_MORE_GRID_STEP = 24;

/** Whether a list of `total` folds at `limit`: folding away a single row saves nothing. */
export const foldsAt = (total: number, limit: number) => total > limit + 1;

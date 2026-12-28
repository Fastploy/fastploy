import { IconAdjustmentsHorizontalFilled, IconChevronDown, IconSearchFilled } from "@tabler/icons-react";
import { useNavigate } from "@tanstack/react-router";
import type { ComponentType, ReactNode } from "react";
import { useDeferredValue, useEffect, useMemo, useState } from "react";
import * as z from "zod";
import { CatchUtils } from "@/shared/utils/catch.utils";
import EmptyState from "@/web/components/custom/empty-state";
import { FilterPicker } from "@/web/components/custom/filter-picker";
import { SearchInput } from "@/web/components/custom/search-input";
import {
    DropdownMenu,
    DropdownMenuCheckboxItem,
    DropdownMenuContent,
    DropdownMenuLabel,
    DropdownMenuTrigger,
} from "@/web/components/ui/dropdown-menu";
import { usePageLocation } from "@/web/lib/hooks/use-page-location";
import { useSearchParams } from "@/web/lib/hooks/use-search-params";
import { cn } from "@/web/lib/utils/utils";
import { fmt } from "./console-format";

export interface ConsoleColumn<T> {
    key: string;
    head: string;
    cell: (row: T) => ReactNode;
    /** A number: right-aligned, in tabular figures. */
    num?: boolean;
    /** Makes the column sortable by this value. */
    sort?: (row: T) => number | string;
    /** In the View menu: shown unless `hidden`, and either way the reader may switch it. */
    optional?: boolean;
    hidden?: boolean;
    /** On a narrow page the row is two lines: the title and its state on the first, `line` under them. */
    phone?: "title" | "end";
    /** The column that takes the room the others leave. */
    grow?: boolean;
}

export interface ConsoleFilter<T> {
    /** The query parameter it reads and writes, so a filtered list is a link. */
    id: string;
    label: string;
    /** The first option is "All" (no parameter). */
    options: { value: string; label: string; count?: number }[];
    test: (row: T, value: string) => boolean;
}

const ALL = "all";
/** Whether a row's searchable words hold the term. */
const hasTerm = (words: string | undefined, term: string) => words?.includes(term) ?? false;

/** No filters: one list for every caller without them, so the list's memos keep. */
const NO_FILTERS: readonly never[] = [];

const PAGE = 25;

type Sort = { key: string; dir: 1 | -1 } | null;

/** The rows a list shows: those holding the search term and passing every chosen filter, in the chosen order. */
function useListView<T>(
    rows: T[],
    text: (row: T) => string,
    filters: readonly ConsoleFilter<T>[],
    columns: ConsoleColumn<T>[],
    term: string,
    sort: Sort,
) {
    const params = useSearchParams();
    const picked = useMemo(
        () =>
            Object.fromEntries(
                filters.map((f) => {
                    const value = params.get(f.id) ?? "";
                    return [f.id, f.options.some((o) => o.value === value) ? value : ""];
                }),
            ),
        [filters, params],
    );
    const texts = useMemo(() => new Map(rows.map((row) => [row, text(row).toLowerCase()])), [rows, text]);
    const needle = term.trim().toLowerCase();
    const view = useMemo(() => {
        const active = filters.filter((f) => picked[f.id]);
        const list = rows.filter(
            (row) => (!needle || hasTerm(texts.get(row), needle)) && active.every((f) => f.test(row, picked[f.id])),
        );
        const by = sort && columns.find((c) => c.key === sort.key)?.sort;
        if (!sort || !by) return list;
        return [...list].sort((a, b) => compare(by(a), by(b)) * sort.dir);
    }, [rows, texts, needle, picked, filters, sort, columns]);
    const filtered = Boolean(needle) || Object.values(picked).some(Boolean);
    return { view, picked, filtered };
}

const compare = (x: number | string, y: number | string) => (x < y ? -1 : x > y ? 1 : 0);

/** Sets a filter's query parameter, or drops it for "All", in place of the current history entry. */
function useSetFilter() {
    const params = useSearchParams();
    const pathname = usePageLocation((location) => location.pathname);
    const navigate = useNavigate();
    return (id: string, value: string) => {
        const next = new URLSearchParams(params);
        if (value === ALL) next.delete(id);
        else next.set(id, value);
        const query = next.toString();
        CatchUtils.detach(
            navigate({ href: query ? `${pathname}?${query}` : pathname, replace: true, resetScroll: false }),
            `filter ${id}`,
        );
    };
}

/** The View menu: which optional columns show. */
function ColumnsMenu<T>({
    columns,
    hidden,
    onToggle,
}: {
    columns: ConsoleColumn<T>[];
    hidden: Set<string>;
    onToggle: (key: string, on: boolean) => void;
}) {
    const optional = columns.filter((c) => c.optional);
    if (!optional.length) return null;
    return (
        <DropdownMenu>
            <DropdownMenuTrigger asChild>
                <button type="button" className="btn btn-sm focus-visible:focus-ring">
                    <IconAdjustmentsHorizontalFilled aria-hidden />
                    View
                </button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end" className="min-w-48">
                <DropdownMenuLabel>Columns</DropdownMenuLabel>
                {optional.map((c) => (
                    <DropdownMenuCheckboxItem
                        key={c.key}
                        checked={!hidden.has(c.key)}
                        onSelect={(event) => event.preventDefault()}
                        onCheckedChange={(on) => onToggle(c.key, on)}
                    >
                        {c.head}
                    </DropdownMenuCheckboxItem>
                ))}
            </DropdownMenuContent>
        </DropdownMenu>
    );
}

const sortWord = (sort: Sort, key: string) =>
    sort?.key === key ? (sort.dir > 0 ? ("ascending" as const) : ("descending" as const)) : undefined;

/** A column's header: its name, a button that sorts by it when it may. */
function ColumnHead<T>({ column, sort, onSort }: { column: ConsoleColumn<T>; sort: Sort; onSort: () => void }) {
    return (
        <th
            scope="col"
            className={cn(column.num && "op-num", column.grow && "op-grow")}
            aria-sort={sortWord(sort, column.key)}
        >
            {column.sort ? (
                <button type="button" className="op-sort focus-visible:focus-ring" onClick={onSort}>
                    {column.head}
                    <IconChevronDown aria-hidden />
                </button>
            ) : (
                column.head
            )}
        </th>
    );
}

/** One row: its cells, the line under them on a narrow page, and its ⋯ menu. */
function ListRow<T>({
    row,
    columns,
    line,
    menu,
}: {
    row: T;
    columns: ConsoleColumn<T>[];
    line?: (row: T) => ReactNode;
    menu?: (row: T) => ReactNode;
}) {
    return (
        <tr>
            {columns.map((c) => (
                <td key={c.key} className={cn(c.num && "op-num", c.grow && "op-grow", c.phone && `c-${c.phone}`)}>
                    {c.cell(row)}
                </td>
            ))}
            {line && <td className="c-line">{line(row)}</td>}
            {menu && <td className="op-menu">{menu(row)}</td>}
        </tr>
    );
}

const nextSort = (current: Sort, key: string): Sort =>
    current?.key !== key ? { key, dir: 1 } : current.dir > 0 ? { key, dir: -1 } : null;

const toggled = (current: Set<string>, key: string, on: boolean) => {
    const next = new Set(current);
    if (on) next.delete(key);
    else next.add(key);
    return next;
};

/** A filter's choices for its picker: "All" first, then each with its count. */
const choicesOf = <T,>(filter: ConsoleFilter<T>) =>
    filter.options.map((o, index) => ({
        value: index === 0 ? ALL : o.value,
        label: o.count !== undefined ? `${o.label} · ${fmt(o.count)}` : o.label,
    }));

/** The table: its sortable header and the rows shown. */
type ListTableProps<T> = {
    rows: T[];
    rowKey: (row: T) => string;
    columns: ConsoleColumn<T>[];
    line?: (row: T) => ReactNode;
    menu?: (row: T) => ReactNode;
    dense?: boolean;
    sort: Sort;
    onSort: (key: string) => void;
};

function ListTable<T>({ rows, rowKey, columns, line, menu, dense, sort, onSort }: ListTableProps<T>) {
    return (
        <table className={cn("op-table", dense && "op-dense")}>
            <thead>
                <tr>
                    {columns.map((c) => (
                        <ColumnHead key={c.key} column={c} sort={sort} onSort={() => onSort(c.key)} />
                    ))}
                    {menu && (
                        <th className="op-menu">
                            <span className="sr-only">Actions</span>
                        </th>
                    )}
                </tr>
            </thead>
            <tbody>
                {rows.map((row) => (
                    <ListRow key={rowKey(row)} row={row} columns={columns} line={line} menu={menu} />
                ))}
            </tbody>
        </table>
    );
}

/** The tools above a list: search, the filters, how many match, and the View menu. */
function ListTools<T>({
    search,
    term,
    onTerm,
    filters,
    picked,
    onFilter,
    shown,
    columns,
    hidden,
    onToggle,
    bare,
}: {
    /** A short list on a page of its own sections: only the View menu. */
    bare?: boolean;
    search: string;
    term: string;
    onTerm: (term: string) => void;
    filters: readonly ConsoleFilter<T>[];
    picked: Record<string, string>;
    onFilter: (id: string, value: string) => void;
    shown: string;
    columns: ConsoleColumn<T>[];
    hidden: Set<string>;
    onToggle: (key: string, on: boolean) => void;
}) {
    if (bare)
        return (
            <div className="op-end">
                <ColumnsMenu columns={columns} hidden={hidden} onToggle={onToggle} />
            </div>
        );
    return (
        <>
            <SearchInput
                containerClassName="op-search"
                placeholder={search}
                aria-label={search}
                value={term}
                onChange={(event) => onTerm(event.target.value)}
            />
            {filters.map((f) => (
                <FilterPicker
                    key={f.id}
                    label={f.label}
                    value={picked[f.id] || ALL}
                    choices={choicesOf(f)}
                    onChange={(value) => onFilter(f.id, value)}
                    chevron
                />
            ))}
            <div className="op-end">
                <span className="op-shown" aria-live="polite">
                    {shown}
                </span>
                <ColumnsMenu columns={columns} hidden={hidden} onToggle={onToggle} />
            </div>
        </>
    );
}

/** What a list keeps of the reader's view between visits: its sort and the optional columns they switched. */
const storedView = z.object({
    sort: z.object({ key: z.string(), dir: z.union([z.literal(1), z.literal(-1)]) }).nullable(),
    hidden: z.array(z.string()),
});

const viewKey = (id: string) => `console-list-${id}`;

function readStoredView(id: string): z.infer<typeof storedView> | undefined {
    try {
        const parsed = storedView.safeParse(JSON.parse(window.localStorage.getItem(viewKey(id)) ?? "null"));
        return parsed.success ? parsed.data : undefined;
    } catch {
        return undefined;
    }
}

function storeView(id: string, view: z.infer<typeof storedView>) {
    try {
        window.localStorage.setItem(viewKey(id), JSON.stringify(view));
    } catch {
        // The list still sorts and switches columns when browser storage is full or off.
    }
}

/**
 * What the reader set on a list: the search term, the sort, the hidden columns and how many rows show. The sort and
 * the columns come back on the next visit, read before the first paint so the table opens as it was left.
 */
function useListState<T>(id: string, columns: ConsoleColumn<T>[]) {
    const params = useSearchParams();
    const [stored] = useState(() => readStoredView(id));
    const storedHidden = new Set(stored?.hidden);
    const [term, setTerm] = useState(() => params.get("q") ?? "");
    const [sort, setSort] = useState<Sort>(() => stored?.sort ?? null);
    const [hidden, setHidden] = useState(
        () =>
            new Set(
                columns.filter((c) => (c.optional && stored ? storedHidden.has(c.key) : c.hidden)).map((c) => c.key),
            ),
    );
    const [shown, setShown] = useState(PAGE);
    const deferredTerm = useDeferredValue(term);
    useEffect(() => storeView(id, { sort, hidden: [...hidden] }), [id, sort, hidden]);
    return {
        term,
        deferredTerm,
        sort,
        hidden,
        shown,
        /** A new search or filter starts again from the first rows. */
        restart: () => setShown(PAGE),
        search: (value: string) => {
            setTerm(value);
            setShown(PAGE);
        },
        sortBy: (key: string) => setSort((current) => nextSort(current, key)),
        toggleColumn: (key: string, on: boolean) => setHidden((current) => toggled(current, key, on)),
        more: () => setShown((count) => count + PAGE),
    };
}

/**
 * The header sticks under the tools, whose height changes as they wrap. The height goes on the list's outer box, which
 * stays while its rows come and go (a search with no results, then a cleared one), from the tools' own ref, so a list
 * that first shows no rows still measures its tools once it has some.
 */
function stickyToolsRef(element: HTMLDivElement | null) {
    const outer = element?.parentElement;
    if (!element || !outer) return;
    const place = () => outer.style.setProperty("--tools-h", `${element.offsetHeight}px`);
    place();
    // Without ResizeObserver (a test DOM) the header keeps its first offset; it only matters once rows scroll.
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(place);
    observer.observe(element);
    return () => observer.disconnect();
}

/** What the foot says, and Load more (or the server's own pager). */
function ListFoot({
    pager,
    count,
    total,
    hidden,
    onMore,
}: {
    pager?: { text: string; actions?: ReactNode };
    count: number;
    total: number;
    hidden?: boolean;
    onMore: () => void;
}) {
    return (
        <div className="list-foot" hidden={hidden}>
            <span>{pager ? pager.text : `Showing ${fmt(count)} of ${fmt(total)}`}</span>
            <span className="grow" />
            {pager
                ? pager.actions
                : count < total && (
                      <button type="button" className="btn btn-sm focus-visible:focus-ring" onClick={onMore}>
                          Load more
                      </button>
                  )}
        </div>
    );
}

/** An empty list or search, with the server's pager kept below it so its other pages stay in reach. */
function ListEmpty({
    icon,
    title,
    pager,
    onMore,
}: {
    icon?: ComponentType<{ className?: string }>;
    title: string;
    pager?: { text: string; actions?: ReactNode };
    onMore: () => void;
}) {
    return (
        <>
            <EmptyState icon={icon} title={title} />
            {pager && <ListFoot pager={pager} count={0} total={0} onMore={onMore} />}
        </>
    );
}

/** The rows `search` and the filters leave, as many as show, and the foot; or the empty result. */
function ListBody<T>({
    view,
    shown,
    label,
    pager,
    bare,
    onMore,
    ...table
}: Omit<ListTableProps<T>, "rows"> & {
    view: T[];
    shown: number;
    label: string;
    pager?: { text: string; actions?: ReactNode };
    bare?: boolean;
    onMore: () => void;
}) {
    if (view.length === 0)
        return (
            <ListEmpty icon={IconSearchFilled} title="No results match your search." pager={pager} onMore={onMore} />
        );
    const count = pager || bare ? view.length : Math.min(shown, view.length);
    return (
        <>
            <section className="op-table-wrap" aria-label={label}>
                <ListTable rows={view.slice(0, count)} {...table} />
            </section>
            <ListFoot pager={pager} count={count} total={view.length} hidden={bare} onMore={onMore} />
        </>
    );
}

/** The "3 of 40" next to the filters, once a search or filter narrows the list. */
const shownOf = (filtered: boolean, count: number, total: number) =>
    filtered && count > 0 ? `${fmt(count)} of ${fmt(total)}` : "";

/**
 * A console list that uses the page (the design's `fpConsole.list`): search and picker filters in sticky tools, a
 * sticky header, sortable columns, a View menu for the optional columns (both kept between visits), 25 rows and Load
 * more. A row's name
 * opens its detail page. On a narrow page a row is two lines with its ⋯ menu at the end. Filters read the URL.
 */
export function ConsoleList<T>({
    id,
    rows,
    rowKey,
    columns,
    label,
    search,
    empty,
    text,
    filters = NO_FILTERS,
    line,
    menu,
    pager,
    dense,
    bare,
}: {
    /** Names the list in browser storage, which keeps its sort and columns between visits. */
    id: string;
    rows: T[];
    rowKey: (row: T) => string;
    columns: ConsoleColumn<T>[];
    /** What the list is, for screen readers. */
    label: string;
    /** The search field's placeholder, such as "Search Organizations…". */
    search: string;
    /** What an empty list says, and its icon. */
    empty: { title: string; icon?: ComponentType<{ className?: string }> };
    /** The words search looks through. */
    text: (row: T) => string;
    filters?: readonly ConsoleFilter<T>[];
    line?: (row: T) => ReactNode;
    /** The row's ⋯ menu, or nothing for a row with nothing to change. */
    menu?: (row: T) => ReactNode;
    /** A list the server pages: its own words and buttons in the foot, in place of Load more. */
    pager?: { text: string; actions?: ReactNode };
    dense?: boolean;
    /** A short list on a page of its own sections: no tools and no foot, every row shown. */
    bare?: boolean;
}) {
    const state = useListState(id, columns);
    const { view, picked, filtered } = useListView(rows, text, filters, columns, state.deferredTerm, state.sort);
    const setFilter = useSetFilter();
    const onFilter = (filter: string, value: string) => {
        state.restart();
        setFilter(filter, value);
    };

    if (rows.length === 0)
        return (
            <div>
                <ListEmpty icon={empty.icon} title={empty.title} pager={pager} onMore={state.more} />
            </div>
        );

    return (
        <div>
            <div ref={stickyToolsRef} className="op-tools" hidden={bare && !columns.some((c) => c.optional)}>
                <ListTools
                    bare={bare}
                    search={search}
                    term={state.term}
                    onTerm={state.search}
                    filters={filters}
                    picked={picked}
                    onFilter={onFilter}
                    shown={shownOf(filtered, view.length, rows.length)}
                    columns={columns}
                    hidden={state.hidden}
                    onToggle={state.toggleColumn}
                />
            </div>
            <ListBody
                view={view}
                shown={state.shown}
                rowKey={rowKey}
                columns={columns.filter((c) => !state.hidden.has(c.key))}
                label={label}
                line={line}
                menu={menu}
                dense={dense}
                sort={state.sort}
                onSort={state.sortBy}
                pager={pager}
                bare={bare}
                onMore={state.more}
            />
        </div>
    );
}

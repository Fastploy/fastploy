import { IconAdjustmentsHorizontal, IconChevronDown, IconSearch } from "@tabler/icons-react";
import { useNavigate } from "@tanstack/react-router";
import type { ComponentType, MouseEvent, ReactNode } from "react";
import { useDeferredValue, useLayoutEffect, useMemo, useRef, useState } from "react";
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
import { fmt } from "./console-ui";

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
const PAGE = 25;

/**
 * A console list that uses the page (the design's `fpConsole.list`): search and picker filters in sticky tools, a
 * sticky header, sortable number columns, a View menu for the optional columns, 25 rows and Load more. A row opens
 * its detail page. On a narrow page a row is two lines with its ⋯ menu at the end. Filters read the URL.
 */
export function ConsoleList<T>({
    rows,
    rowKey,
    columns,
    label,
    search,
    empty,
    emptyIcon,
    text,
    href,
    filters = [],
    line,
    menu,
    pager,
    dense,
    bare,
}: {
    rows: T[];
    rowKey: (row: T) => string;
    columns: ConsoleColumn<T>[];
    /** What the list is, for screen readers. */
    label: string;
    /** The search field's placeholder, such as "Search Organizations…". */
    search: string;
    /** What an empty list says. */
    empty: string;
    emptyIcon?: ComponentType<{ className?: string }>;
    /** The words search looks through. */
    text: (row: T) => string;
    href?: (row: T) => string | undefined;
    filters?: ConsoleFilter<T>[];
    line?: (row: T) => ReactNode;
    /** The row's ⋯ menu, or nothing for a row with nothing to change. */
    menu?: (row: T) => ReactNode;
    /** A list the server pages: its own words and buttons in the foot, in place of Load more. */
    pager?: { text: string; actions?: ReactNode };
    dense?: boolean;
    /** A short list on a page of its own sections: no tools and no foot, every row shown. */
    bare?: boolean;
}) {
    const params = useSearchParams();
    const pathname = usePageLocation((location) => location.pathname);
    const navigate = useNavigate();
    const [term, setTerm] = useState(() => params.get("q") ?? "");
    const deferredTerm = useDeferredValue(term);
    const [sort, setSort] = useState<{ key: string; dir: 1 | -1 } | null>(null);
    const [hidden, setHidden] = useState(() => new Set(columns.filter((c) => c.hidden).map((c) => c.key)));
    const [shown, setShown] = useState(PAGE);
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
    const needle = deferredTerm.trim().toLowerCase();
    const view = useMemo(() => {
        const list = rows.filter(
            (row) =>
                (!needle || texts.get(row)?.includes(needle)) &&
                filters.every((f) => !picked[f.id] || f.test(row, picked[f.id])),
        );
        const column = sort && columns.find((c) => c.key === sort.key);
        if (!sort || !column?.sort) return list;
        const by = column.sort;
        return [...list].sort((a, b) => {
            const x = by(a);
            const y = by(b);
            return (x < y ? -1 : x > y ? 1 : 0) * sort.dir;
        });
    }, [rows, texts, needle, picked, filters, sort, columns]);

    const tools = useRef<HTMLDivElement>(null);
    const wrap = useRef<HTMLElement>(null);
    // The header sticks under the tools, whose height changes as they wrap.
    useLayoutEffect(() => {
        const element = tools.current;
        // Without ResizeObserver (a test DOM) the header keeps its first offset; it only matters once rows scroll.
        if (!element || typeof ResizeObserver === "undefined") return;
        wrap.current?.style.setProperty("--tools-h", `${element.offsetHeight}px`);
        const observer = new ResizeObserver(() =>
            wrap.current?.style.setProperty("--tools-h", `${element.offsetHeight}px`),
        );
        observer.observe(element);
        return () => observer.disconnect();
    }, []);

    if (rows.length === 0) return <EmptyState icon={emptyIcon} title={empty} />;

    const visible = columns.filter((c) => !hidden.has(c.key));
    const filtered = Boolean(needle) || Object.values(picked).some(Boolean);
    const count = pager || bare ? view.length : Math.min(shown, view.length);
    const setFilter = (id: string, value: string) => {
        const next = new URLSearchParams(params);
        if (value === ALL) next.delete(id);
        else next.set(id, value);
        setShown(PAGE);
        const query = next.toString();
        CatchUtils.detach(
            navigate({ href: query ? `${pathname}?${query}` : pathname, replace: true, resetScroll: false }),
            `filter ${id}`,
        );
    };
    const openRow = (event: MouseEvent<HTMLTableRowElement>, target: string | undefined) => {
        if (!target || (event.target as HTMLElement).closest("a, button, [role=menu]")) return;
        if (window.getSelection()?.toString()) return;
        CatchUtils.detach(navigate({ href: target }), "open row");
    };
    const toggleSort = (key: string) =>
        setSort((current) => (current?.key !== key ? { key, dir: 1 } : current.dir > 0 ? { key, dir: -1 } : null));

    return (
        <div>
            <div ref={tools} className="op-tools" hidden={bare}>
                <SearchInput
                    containerClassName="op-search"
                    placeholder={search}
                    aria-label={search}
                    value={term}
                    onChange={(event) => {
                        setTerm(event.target.value);
                        setShown(PAGE);
                    }}
                />
                {filters.map((f) => (
                    <FilterPicker
                        key={f.id}
                        label={f.label}
                        value={picked[f.id] || ALL}
                        choices={f.options.map((o, index) => ({
                            value: index === 0 ? ALL : o.value,
                            label: o.count !== undefined ? `${o.label} · ${fmt(o.count)}` : o.label,
                        }))}
                        onChange={(value) => setFilter(f.id, value)}
                    />
                ))}
                <div className="op-end">
                    <span className="op-shown" aria-live="polite">
                        {filtered && view.length > 0 ? `${fmt(view.length)} of ${fmt(rows.length)}` : ""}
                    </span>
                    {columns.some((c) => c.optional) && (
                        <DropdownMenu>
                            <DropdownMenuTrigger asChild>
                                <button type="button" className="btn btn-sm focus-visible:focus-ring">
                                    <IconAdjustmentsHorizontal aria-hidden />
                                    View
                                </button>
                            </DropdownMenuTrigger>
                            <DropdownMenuContent align="end" className="w-48">
                                <DropdownMenuLabel>Columns</DropdownMenuLabel>
                                {columns
                                    .filter((c) => c.optional)
                                    .map((c) => (
                                        <DropdownMenuCheckboxItem
                                            key={c.key}
                                            checked={!hidden.has(c.key)}
                                            onSelect={(event) => event.preventDefault()}
                                            onCheckedChange={(on) =>
                                                setHidden((current) => {
                                                    const next = new Set(current);
                                                    if (on) next.delete(c.key);
                                                    else next.add(c.key);
                                                    return next;
                                                })
                                            }
                                        >
                                            {c.head}
                                        </DropdownMenuCheckboxItem>
                                    ))}
                            </DropdownMenuContent>
                        </DropdownMenu>
                    )}
                </div>
            </div>
            {view.length === 0 ? (
                <EmptyState icon={IconSearch} title="No results match your search." />
            ) : (
                <>
                    <section ref={wrap} className="op-table-wrap" aria-label={label}>
                        <table className={cn("op-table", dense && "op-dense")}>
                            <thead>
                                <tr>
                                    {visible.map((c) => (
                                        <th
                                            key={c.key}
                                            scope="col"
                                            className={cn(c.num && "op-num", c.grow && "op-grow")}
                                            aria-sort={
                                                sort?.key === c.key
                                                    ? sort.dir > 0
                                                        ? "ascending"
                                                        : "descending"
                                                    : undefined
                                            }
                                        >
                                            {c.sort ? (
                                                <button
                                                    type="button"
                                                    className="op-sort focus-visible:focus-ring"
                                                    onClick={() => toggleSort(c.key)}
                                                >
                                                    {c.head}
                                                    <IconChevronDown aria-hidden />
                                                </button>
                                            ) : (
                                                c.head
                                            )}
                                        </th>
                                    ))}
                                    {menu && (
                                        <th className="op-menu">
                                            <span className="sr-only">Actions</span>
                                        </th>
                                    )}
                                </tr>
                            </thead>
                            <tbody>
                                {view.slice(0, count).map((row) => {
                                    const target = href?.(row);
                                    return (
                                        <tr
                                            key={rowKey(row)}
                                            data-href={target}
                                            onClick={(event) => openRow(event, target)}
                                        >
                                            {visible.map((c) => (
                                                <td
                                                    key={c.key}
                                                    className={cn(
                                                        c.num && "op-num",
                                                        c.grow && "op-grow",
                                                        c.phone && `c-${c.phone}`,
                                                    )}
                                                >
                                                    {c.cell(row)}
                                                </td>
                                            ))}
                                            {line && <td className="c-line">{line(row)}</td>}
                                            {menu && <td className="op-menu">{menu(row)}</td>}
                                        </tr>
                                    );
                                })}
                            </tbody>
                        </table>
                    </section>
                    <div className="op-foot" hidden={bare}>
                        <span>{pager ? pager.text : `Showing ${fmt(count)} of ${fmt(view.length)}`}</span>
                        <span className="op-grow" />
                        {pager
                            ? pager.actions
                            : count < view.length && (
                                  <button
                                      type="button"
                                      className="btn btn-sm focus-visible:focus-ring"
                                      onClick={() => setShown((n) => n + PAGE)}
                                  >
                                      Load more
                                  </button>
                              )}
                    </div>
                </>
            )}
        </div>
    );
}

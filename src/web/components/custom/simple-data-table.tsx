import {
    type ColumnDef,
    type ColumnFiltersState,
    type ColumnVisibilityState,
    columnFilteringFeature,
    columnVisibilityFeature,
    createFilteredRowModel,
    createPaginatedRowModel,
    createSortedRowModel,
    type FilterFn,
    filterFn_includesString,
    globalFilteringFeature,
    type PaginationState,
    type ReactTable,
    type Row,
    type RowSelectionState,
    rowPaginationFeature,
    rowSelectionFeature,
    rowSortingFeature,
    type SortingState,
    sortFn_alphanumeric,
    sortFn_basic,
    sortFn_datetime,
    sortFn_text,
    tableFeatures,
    useTable,
} from "@tanstack/react-table";
import { type ReactNode, useEffect, useEffectEvent, useLayoutEffect, useMemo, useRef, useState } from "react";
import * as z from "zod";
import { ReactNodeUtils } from "@/shared/utils/react-node.utils";
import { ClickTarget } from "@/web/components/custom/click-target";
import EmptyState from "@/web/components/custom/empty-state";
import { SearchInput } from "@/web/components/custom/search-input";
import { Checkbox } from "@/web/components/ui/checkbox";
import { DataTableColumnHeader } from "@/web/components/ui/column-header";
import { DataTableViewOptions } from "@/web/components/ui/column-toggle";
import { Link } from "@/web/components/ui/link";
import { LIST_ROW_LINK } from "@/web/components/ui/list-row";
import { DataTablePagination } from "@/web/components/ui/pagination";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/web/components/ui/table";
import { usePageLocation } from "@/web/lib/hooks/use-page-location";
import { LIST_PAGE_SIZE } from "@/web/lib/utils/pagination.utils";
import { cn } from "@/web/lib/utils/utils";

const dataTableFeatures = tableFeatures({
    columnFilteringFeature,
    columnVisibilityFeature,
    globalFilteringFeature,
    rowPaginationFeature,
    rowSelectionFeature,
    rowSortingFeature,
    filteredRowModel: createFilteredRowModel(),
    paginatedRowModel: createPaginatedRowModel(),
    sortedRowModel: createSortedRowModel(),
    filterFns: { includesString: filterFn_includesString },
    sortFns: {
        alphanumeric: sortFn_alphanumeric,
        basic: sortFn_basic,
        datetime: sortFn_datetime,
        text: sortFn_text,
    },
});

export type DataTableFeatures = typeof dataTableFeatures;

/** [accessorKey, header, visible by default, custom cell] */
type SimpleTableColumn<TData> = [string, string, boolean, (item: TData) => ReactNode] | [string, string, boolean];

type SimpleDataTableProps<TData> = {
    /** Page actions for this list (Invite, Create…). Sit right-aligned in the toolbar, beside View. */
    toolbar?: ReactNode;
    tableIdentifier?: string;
    columns: SimpleTableColumn<TData>[];
    data: TData[];
    hideSearchBar?: boolean;
    showSelectCheckbox?: boolean;
    /** Opens a row in place, such as a sheet. The whole row is the target. */
    onItemClick?: (selectedItem: TData) => void;
    /**
     * Where a row leads, as a link on its first column that the whole row opens; none makes that row inert,
     * such as a Project being deleted. Takes precedence over `onItemClick`.
     */
    onItemClickLink?: (selectedItem: TData) => string | undefined;
    actionCol?: (selectedItem: TData) => ReactNode;
    onRowSelectionUpdate?: (selectedItems: TData[]) => void;
    columnFilters?: { accessorKey: string; filterLabel: string; filterFunction: (item: TData) => boolean }[];
    emptyTitle?: string;
    emptyDescription?: string;
};

/** Lists at or below this length skip the search field. */
const SEARCH_THRESHOLD = 8;

export function SimpleDataTable<TData extends object>(props: SimpleDataTableProps<TData>) {
    const pathName = usePageLocation((location) => location.pathname);
    const storageKey = `table-${props.tableIdentifier ?? pathName}`;
    return <DataTable key={storageKey} storageKey={storageKey} {...props} />;
}

function DataTable<TData extends object>({
    storageKey,
    columns,
    data,
    onRowSelectionUpdate,
    hideSearchBar,
    emptyTitle = "No results",
    emptyDescription,
    toolbar,
    ...columnOptions
}: SimpleDataTableProps<TData> & { storageKey: string }) {
    const view = usePersistedView(storageKey, columns);
    const [rowSelection, setRowSelection] = useRowSelection(data, onRowSelectionUpdate);
    const [tableColumnFilters, setTableColumnFilters] = useState<ColumnFiltersState>([]);
    const tableColumns = useTableColumns(columns, columnOptions);
    // Kept across renders, so each search keystroke only filters and each row's text is read once.
    const globalFilterFn = useMemo(() => globalFilterFnFor(columns), [columns]);

    const table = useTable({
        features: dataTableFeatures,
        data,
        columns: tableColumns,
        ...view.handlers,
        onColumnFiltersChange: setTableColumnFilters,
        onRowSelectionChange: setRowSelection,
        enableGlobalFilter: true,
        globalFilterFn,
        state: { ...view.state, columnFilters: tableColumnFilters, rowSelection },
    });

    if (data.length === 0) {
        return <EmptyState title={emptyTitle} description={emptyDescription} action={toolbar} />;
    }

    return (
        <DataTableLayout
            table={table}
            dataLength={data.length}
            columnCount={tableColumns.length}
            hideSearchBar={hideSearchBar}
            toolbar={toolbar}
            rowTarget={Boolean(columnOptions.onItemClick || columnOptions.onItemClickLink)}
        />
    );
}

type ColumnOptions<TData> = Pick<
    SimpleDataTableProps<TData>,
    "actionCol" | "columnFilters" | "onItemClick" | "onItemClickLink" | "showSelectCheckbox"
>;

/**
 * The table's columns: optional selection checkboxes, the configured columns, then the optional actions.
 * Built again only when the caller passes new ones, so a table's own state changes, such as a search
 * keystroke, keep the table's row models.
 */
function useTableColumns<TData extends object>(
    columns: SimpleTableColumn<TData>[],
    { actionCol, columnFilters, onItemClick, onItemClickLink, showSelectCheckbox }: ColumnOptions<TData>,
) {
    return useMemo(
        () => [
            ...(showSelectCheckbox ? [selectionColumn<TData>()] : []),
            ...buildColumns(columns, columnFilters, { onItemClick, onItemClickLink }),
            ...(actionCol ? [actionColumn(actionCol)] : []),
        ],
        [columns, actionCol, columnFilters, onItemClick, onItemClickLink, showSelectCheckbox],
    );
}

const DEFAULT_PAGINATION: PaginationState = { pageSize: LIST_PAGE_SIZE, pageIndex: 0 };

function columnVisibilityOf<TData>(columns: SimpleTableColumn<TData>[], stored?: Record<string, boolean>) {
    return Object.fromEntries(columns.map(([key, , isVisible]) => [key, stored?.[key] ?? isVisible]));
}

/**
 * Sorting, search, paging and column visibility, restored from and saved to browser storage. Storage
 * exists only in the browser, so the server and hydration render the default view with real rows, and
 * the stored view replaces it before the browser paints again.
 */
function usePersistedView<TData>(storageKey: string, columns: SimpleTableColumn<TData>[]) {
    const [sorting, setSorting] = useState<SortingState>([]);
    const [globalFilter, setGlobalFilter] = useState<unknown>("");
    const [pagination, setPagination] = useState<PaginationState>(DEFAULT_PAGINATION);
    const [columnVisibility, setColumnVisibility] = useState<ColumnVisibilityState>(() => columnVisibilityOf(columns));
    const [restored, setRestored] = useState(false);

    const restore = useEffectEvent(() => {
        const stored = { ...readView("localStorage", storageKey), ...readView("sessionStorage", storageKey) };
        setSorting(stored.sorting ?? []);
        setGlobalFilter(stored.globalFilter ?? "");
        setPagination({
            pageSize: stored.paginationPageSize ?? DEFAULT_PAGINATION.pageSize,
            pageIndex: stored.paginationPageIndex ?? DEFAULT_PAGINATION.pageIndex,
        });
        setColumnVisibility(columnVisibilityOf(columns, stored.columnVisibility));
        setRestored(true);
    });
    useLayoutEffect(() => restore(), []);

    useEffect(() => {
        // Until the stored view is back, saving would overwrite it with the defaults.
        if (!restored) return;
        persistView("localStorage", storageKey, {
            columnVisibility,
            sorting,
            paginationPageSize: pagination.pageSize,
        });
        persistView("sessionStorage", storageKey, { globalFilter, paginationPageIndex: pagination.pageIndex });
    }, [restored, storageKey, sorting, columnVisibility, globalFilter, pagination]);

    return {
        state: { sorting, globalFilter, pagination, columnVisibility },
        handlers: {
            onSortingChange: setSorting,
            onGlobalFilterChange: setGlobalFilter,
            onPaginationChange: setPagination,
            onColumnVisibilityChange: setColumnVisibility,
        },
    };
}

/** Row selection state that reports the selected items whenever the selection or the data changes. */
function useRowSelection<TData>(data: TData[], onRowSelectionUpdate?: (selectedItems: TData[]) => void) {
    const [rowSelection, setRowSelection] = useState<RowSelectionState>({});
    const reported = useRef<TData[]>([]);
    // Callers may pass a new data array every render; reporting an unchanged selection would loop.
    const notifySelection = useEffectEvent((selectedItems: TData[]) => {
        const previous = reported.current;
        if (previous.length === selectedItems.length && previous.every((item, index) => item === selectedItems[index]))
            return;
        reported.current = selectedItems;
        onRowSelectionUpdate?.(selectedItems);
    });
    useEffect(() => {
        // react-doctor-disable-next-line react-doctor/no-pass-data-to-parent, react-doctor/no-pass-live-state-to-parent -- the table owns its selection and also reports when `data` changes, which no event covers: callers match the reported items against the current rows by identity
        notifySelection(data.filter((_, index) => Boolean(rowSelection[index])));
    }, [rowSelection, data]);
    return [rowSelection, setRowSelection] as const;
}

function DataTableLayout<TData extends object>({
    table,
    dataLength,
    columnCount,
    hideSearchBar,
    toolbar,
    rowTarget,
}: {
    table: ReactTable<DataTableFeatures, TData>;
    dataLength: number;
    columnCount: number;
    hideSearchBar?: boolean;
    toolbar?: ReactNode;
    rowTarget: boolean;
}) {
    const { showSearch, showPagination } = layoutVisibility(table, dataLength, hideSearchBar);

    return (
        <div>
            <div className="flex items-center gap-2 py-3">
                {showSearch && <TableSearch table={table} />}
                <div className="ml-auto flex shrink-0 items-center gap-2">
                    <DataTableViewOptions table={table} />
                    {toolbar}
                </div>
            </div>
            {/* `data-simple-table` stacks each row into a card in a narrow container, such as a phone (globals.css). */}
            <div data-simple-table className="@container/data-table overflow-hidden rounded-xl border">
                <Table>
                    <TableHeader>
                        {table.getHeaderGroups().map((headerGroup) => (
                            <TableRow key={headerGroup.id}>
                                {headerGroup.headers.map((header) => (
                                    <TableHead key={header.id}>
                                        {header.isPlaceholder
                                            ? null
                                            : renderSlot(header.column.columnDef.header, header.getContext())}
                                    </TableHead>
                                ))}
                            </TableRow>
                        ))}
                    </TableHeader>
                    <DataTableRows table={table} columnCount={columnCount} rowTarget={rowTarget} />
                </Table>
            </div>
            {showPagination && (
                <div className="mt-3">
                    <DataTablePagination table={table} />
                </div>
            )}
        </div>
    );
}

/**
 * Search and paging are tools for long lists; on a short one they are noise. A list that pages,
 * or one already filtered, keeps its search field.
 */
function layoutVisibility<TData extends object>(
    table: ReactTable<DataTableFeatures, TData>,
    dataLength: number,
    hideSearchBar = false,
) {
    const { globalFilter, pagination } = table.state;
    const hasFilter = typeof globalFilter === "string" && globalFilter.length > 0;
    return {
        showPagination: table.getPrePaginatedRowModel().rows.length > pagination.pageSize || pagination.pageIndex > 0,
        showSearch: !hideSearchBar && (dataLength > SEARCH_THRESHOLD || dataLength > pagination.pageSize || hasFilter),
    };
}

function TableSearch<TData extends object>({ table }: { table: ReactTable<DataTableFeatures, TData> }) {
    const { globalFilter } = table.state;
    return (
        <SearchInput
            placeholder="Search…"
            value={typeof globalFilter === "string" || typeof globalFilter === "number" ? globalFilter : ""}
            onChange={(event) => table.setGlobalFilter(event.target.value)}
            containerClassName="min-w-0 max-w-sm flex-1"
        />
    );
}

function DataTableRows<TData extends object>({
    table,
    columnCount,
    rowTarget,
}: {
    table: ReactTable<DataTableFeatures, TData>;
    columnCount: number;
    /** Rows open from their first column, so the whole row is one target (globals.css lifts other controls). */
    rowTarget: boolean;
}) {
    const { rows } = table.getRowModel();
    return (
        <TableBody>
            {rows.length ? (
                rows.map((row) => (
                    <TableRow
                        key={row.id}
                        data-state={row.getIsSelected() && "selected"}
                        data-row-target={rowTarget || undefined}
                    >
                        {row.getVisibleCells().map((cell) => (
                            <TableCell key={cell.id} {...cellRole(cell.column.columnDef)}>
                                {renderSlot(cell.column.columnDef.cell, cell.getContext())}
                            </TableCell>
                        ))}
                    </TableRow>
                ))
            ) : (
                <TableRow>
                    <TableCell colSpan={columnCount} className="h-24 text-center">
                        No results match your search.
                    </TableCell>
                </TableRow>
            )}
        </TableBody>
    );
}

/**
 * What a cell is to the stacked layout: the row's title, its checkbox or actions, or a value with the
 * column's name as its label.
 */
function cellRole(columnDef: object): { "data-cell"?: string; "data-label"?: string } {
    if ("primary" in columnDef && columnDef.primary) return { "data-cell": "primary" };
    if ("id" in columnDef && (columnDef.id === "select" || columnDef.id === "actions"))
        return { "data-cell": columnDef.id };
    return "headerName" in columnDef && typeof columnDef.headerName === "string" && columnDef.headerName
        ? { "data-label": columnDef.headerName }
        : {};
}

/**
 * Calls a header or cell template as a function. flexRender mounts it as a component, and the column
 * definitions are rebuilt whenever the caller renders, so each such render would remount it and drop its
 * state: an open menu closes and column filter selections reset.
 */
function renderSlot<TProps>(template: string | ((props: TProps) => ReactNode) | undefined, props: TProps) {
    return typeof template === "function" ? template(props) : template;
}

function cellText<TData extends object>(item: TData, accessorKey: string, cell?: (item: TData) => ReactNode) {
    return ReactNodeUtils.getTextFromReactElement(cell ? cell(item) : String(Reflect.get(item, accessorKey) ?? ""));
}

function globalFilterFnFor<TData extends object>(columns: SimpleTableColumn<TData>[]) {
    // Custom cells are rendered to read their text; each item's text is read once, not once per keystroke.
    const texts = new WeakMap<TData, string>();
    const rowText = (row: Row<DataTableFeatures, TData>) =>
        row
            .getAllCells()
            .map((cell) => {
                const custom = columns.find((col) => col[0] === cell.column.id)?.[3];
                const value = custom ? cellText(row.original, cell.column.id, custom) : undefined;
                return (typeof value === "string" ? value : String(cell.getValue() ?? "")).toLowerCase();
            })
            .join(" ");
    return (row: Row<DataTableFeatures, TData>, _columnId: string, searchTerm: string) => {
        if (!searchTerm || Array.isArray(searchTerm)) return true;
        let text = texts.get(row.original);
        if (text === undefined) {
            text = rowText(row);
            texts.set(row.original, text);
        }
        return text.includes(searchTerm.toLowerCase());
    };
}

function buildColumns<TData extends object>(
    columns: SimpleTableColumn<TData>[],
    columnFilters: SimpleDataTableProps<TData>["columnFilters"],
    activation: RowActivation<TData>,
): ColumnDef<DataTableFeatures, TData>[] {
    const firstVisibleColumn = columns.findIndex(([, , isVisible]) => isVisible);
    return columns.map(
        (
            [accessorKey, header, , customCell],
            columnIndex,
        ): ColumnDef<DataTableFeatures, TData> & { headerName: string; primary: boolean } => {
            const filters = columnFilters?.filter((filter) => filter.accessorKey === accessorKey);
            const filterFn: FilterFn<DataTableFeatures, TData> = (row, _columnId, searchTerm) => {
                if (searchTerm === undefined || searchTerm === null || searchTerm === "") return true;
                if (filters && filters.length > 0) {
                    if (!Array.isArray(searchTerm))
                        return filters.some((filter) => filter.filterFunction(row.original));
                    const terms = new Set(searchTerm);
                    return filters.some(
                        (filter) =>
                            terms.has(`${filter.accessorKey}_${filter.filterLabel}`) &&
                            filter.filterFunction(row.original),
                    );
                }
                const value = cellText(row.original, accessorKey, customCell);
                return typeof value === "string" && value.toLowerCase().includes(String(searchTerm).toLowerCase());
            };
            const renderCell = (item: TData) =>
                customCell ? customCell(item) : String(Reflect.get(item, accessorKey) ?? "");
            const primary = columnIndex === firstVisibleColumn;
            return {
                accessorKey,
                headerName: header,
                primary,
                filterFn,
                header: ({ column }) =>
                    header && (
                        <DataTableColumnHeader
                            disableSorting={!!customCell}
                            column={column}
                            title={header}
                            filterOptions={filters}
                        />
                    ),
                ...(primary && (activation.onItemClick || activation.onItemClickLink)
                    ? { cell: ({ row }) => rowTarget(row.original, renderCell(row.original), activation) }
                    : customCell && { cell: ({ row }) => customCell(row.original) }),
            };
        },
    );
}

type RowActivation<TData> = Pick<SimpleDataTableProps<TData>, "onItemClick" | "onItemClickLink">;

/** Its overlay spans the row; keyboard focus stays on it and rings the whole row. */
const ROW_TARGET = cn(
    LIST_ROW_LINK,
    "block min-w-0 outline-none focus-visible:after:ring-2 focus-visible:after:ring-inset focus-visible:after:ring-ring/50",
);

/** The first column's content as the row's one target: a link where the row leads somewhere, else a button. */
function rowTarget<TData>(item: TData, content: ReactNode, { onItemClick, onItemClickLink }: RowActivation<TData>) {
    if (onItemClickLink) {
        const href = onItemClickLink(item);
        return href ? (
            <Link href={href} data-row-link className={ROW_TARGET}>
                {content}
            </Link>
        ) : (
            content
        );
    }
    return (
        <ClickTarget data-row-link className={cn(ROW_TARGET, "cursor-pointer")} onClick={() => onItemClick?.(item)}>
            {content}
        </ClickTarget>
    );
}

function actionColumn<TData extends object>(
    actionCol: (selectedItem: TData) => ReactNode,
): ColumnDef<DataTableFeatures, TData> {
    return { id: "actions", cell: ({ row }) => actionCol(row.original) };
}

function selectionColumn<TData extends object>(): ColumnDef<DataTableFeatures, TData> {
    return {
        id: "select",
        header: ({ table }) => (
            <Checkbox
                checked={table.getIsAllPageRowsSelected() || (table.getIsSomePageRowsSelected() && "indeterminate")}
                onCheckedChange={(value) => table.toggleAllPageRowsSelected(!!value)}
                aria-label="Select all"
            />
        ),
        cell: ({ row }) => (
            <Checkbox
                checked={row.getIsSelected()}
                onCheckedChange={(value) => row.toggleSelected(!!value)}
                aria-label="Select row"
            />
        ),
        enableSorting: false,
        enableHiding: false,
    };
}

const localView = z.object({
    columnVisibility: z.record(z.string(), z.boolean()).optional(),
    sorting: z.array(z.object({ id: z.string(), desc: z.boolean() })).optional(),
    paginationPageSize: z.number().int().positive().optional(),
});
const sessionView = z.object({
    globalFilter: z.string().optional(),
    paginationPageIndex: z.number().int().nonnegative().optional(),
});

function readView(
    storage: "localStorage" | "sessionStorage",
    key: string,
): Partial<z.infer<typeof localView> & z.infer<typeof sessionView>> {
    try {
        const schema = storage === "localStorage" ? localView : sessionView;
        const result = schema.safeParse(JSON.parse(window[storage].getItem(key) ?? "{}"));
        return result.success ? result.data : {};
    } catch {
        return {};
    }
}

function persistView(storage: "localStorage" | "sessionStorage", key: string, value: unknown) {
    try {
        window[storage].setItem(key, JSON.stringify(value));
    } catch {
        // Table interaction remains available when browser storage is full or disabled.
    }
}

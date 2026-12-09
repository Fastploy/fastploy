import {
    IconChevronLeft as ChevronLeftIcon,
    IconChevronRight as ChevronRightIcon,
    IconChevronsLeft as DoubleArrowLeftIcon,
    IconChevronsRight as DoubleArrowRightIcon,
} from "@tabler/icons-react";
import type { ReactTable } from "@tanstack/react-table";
import type { DataTableFeatures } from "@/web/components/custom/simple-data-table";
import { LIST_PAGE_SIZES } from "@/web/lib/utils/pagination.utils";
import { Button } from "./button";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "./select";

type PagerProps = {
    pageIndex: number;
    pageCount: number;
    pageSize: number;
    /** The sizes people can pick; a grid of cards passes multiples of its columns. */
    pageSizes?: readonly number[];
    onPageIndexChange: (pageIndex: number) => void;
    onPageSizeChange: (pageSize: number) => void;
};

/** The one pager under every list and table that is longer than a page. */
export function Pager({
    pageIndex,
    pageCount,
    pageSize,
    pageSizes = LIST_PAGE_SIZES,
    onPageIndexChange,
    onPageSizeChange,
}: PagerProps) {
    const canPrevious = pageIndex > 0;
    const canNext = pageIndex < pageCount - 1;
    return (
        <nav className="flex flex-wrap items-center justify-end gap-x-6 gap-y-2" aria-label="Pages">
            <div className="flex items-center gap-2">
                <p className="text-label-14 text-muted-foreground">Rows per page</p>
                <Select value={`${pageSize}`} onValueChange={(value) => onPageSizeChange(Number(value))}>
                    <SelectTrigger className="h-8 w-[70px]" aria-label="Rows per page">
                        <SelectValue placeholder={pageSize} />
                    </SelectTrigger>
                    <SelectContent side="top">
                        {pageSizes.map((size) => (
                            <SelectItem key={size} value={`${size}`}>
                                {size}
                            </SelectItem>
                        ))}
                    </SelectContent>
                </Select>
            </div>
            <p className="text-label-14 tabular-nums">
                Page {pageIndex + 1} of {Math.max(pageCount, 1)}
            </p>
            <div className="flex items-center gap-2">
                <Button
                    variant="outline"
                    className="hidden size-8 p-0 lg:flex"
                    onClick={() => onPageIndexChange(0)}
                    disabled={!canPrevious}
                >
                    <span className="sr-only">Go to first page</span>
                    <DoubleArrowLeftIcon className="size-4" />
                </Button>
                <Button
                    variant="outline"
                    className="size-8 p-0"
                    onClick={() => onPageIndexChange(pageIndex - 1)}
                    disabled={!canPrevious}
                >
                    <span className="sr-only">Go to previous page</span>
                    <ChevronLeftIcon className="size-4" />
                </Button>
                <Button
                    variant="outline"
                    className="size-8 p-0"
                    onClick={() => onPageIndexChange(pageIndex + 1)}
                    disabled={!canNext}
                >
                    <span className="sr-only">Go to next page</span>
                    <ChevronRightIcon className="size-4" />
                </Button>
                <Button
                    variant="outline"
                    className="hidden size-8 p-0 lg:flex"
                    onClick={() => onPageIndexChange(pageCount - 1)}
                    disabled={!canNext}
                >
                    <span className="sr-only">Go to last page</span>
                    <DoubleArrowRightIcon className="size-4" />
                </Button>
            </div>
        </nav>
    );
}

export function DataTablePagination<TData extends object>({ table }: { table: ReactTable<DataTableFeatures, TData> }) {
    return (
        <Pager
            pageIndex={table.state.pagination.pageIndex}
            pageCount={table.getPageCount()}
            pageSize={table.state.pagination.pageSize}
            onPageIndexChange={table.setPageIndex}
            onPageSizeChange={table.setPageSize}
        />
    );
}

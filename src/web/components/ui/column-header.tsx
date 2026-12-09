import {
    IconArrowDown as ArrowDownIcon,
    IconArrowUp as ArrowUpIcon,
    IconSelector as CaretSortIcon,
    IconEyeOff as EyeNoneIcon,
    IconFilter as FilterIcon,
    IconFilterOff as FilterX,
    IconTrash as Trash2,
} from "@tabler/icons-react";
import type { Column } from "@tanstack/react-table";
import type { DataTableFeatures } from "@/web/components/custom/simple-data-table";
import { cn } from "@/web/lib/utils/utils";
import { Button } from "./button";
import {
    DropdownMenu,
    DropdownMenuCheckboxItem,
    DropdownMenuContent,
    DropdownMenuItem,
    DropdownMenuLabel,
    DropdownMenuSeparator,
    DropdownMenuTrigger,
} from "./dropdown-menu";

interface DataTableColumnHeaderProps<TData extends object, TValue> extends React.HTMLAttributes<HTMLDivElement> {
    column: Column<DataTableFeatures, TData, TValue>;
    title: string;
    filterOptions?: {
        accessorKey: string;
        filterLabel: string;
    }[];
    disableSorting?: boolean;
}

const sortIcons = { asc: ArrowUpIcon, desc: ArrowDownIcon, false: CaretSortIcon };

export function DataTableColumnHeader<TData extends object, TValue>({
    column,
    title,
    className,
    filterOptions = [],
    disableSorting = false,
}: DataTableColumnHeaderProps<TData, TValue>) {
    if (!column.getCanSort() && filterOptions.length === 0) {
        return <div className={cn(className)}>{title}</div>;
    }

    const SortIcon = sortIcons[`${column.getIsSorted()}`];
    return (
        <div className={cn("flex items-center space-x-1", className)}>
            <DropdownMenu>
                <DropdownMenuTrigger asChild>
                    <Button
                        variant="ghost"
                        size="sm"
                        className="-ml-2 h-7 gap-1 px-2 text-label-12 font-medium text-muted-foreground data-[state=open]:bg-accent"
                    >
                        <span>{title}</span>
                        {!disableSorting && <SortIcon className="size-3.5" />}
                    </Button>
                </DropdownMenuTrigger>
                {!disableSorting && (
                    <DropdownMenuContent align="start">
                        <DropdownMenuItem onClick={() => column.toggleSorting(false)}>
                            <ArrowUpIcon className="mr-2 h-3.5 w-3.5 text-muted-foreground/70" />
                            Asc
                        </DropdownMenuItem>
                        <DropdownMenuItem onClick={() => column.toggleSorting(true)}>
                            <ArrowDownIcon className="mr-2 h-3.5 w-3.5 text-muted-foreground/70" />
                            Desc
                        </DropdownMenuItem>
                        <DropdownMenuSeparator />
                        <DropdownMenuItem onClick={() => column.toggleVisibility(false)}>
                            <EyeNoneIcon className="mr-2 h-3.5 w-3.5 text-muted-foreground/70" />
                            Hide
                        </DropdownMenuItem>
                    </DropdownMenuContent>
                )}
            </DropdownMenu>

            {filterOptions.length > 0 && <ColumnFilterMenu column={column} filterOptions={filterOptions} />}
        </div>
    );
}

function ColumnFilterMenu<TData extends object, TValue>({
    column,
    filterOptions,
}: {
    column: Column<DataTableFeatures, TData, TValue>;
    filterOptions: NonNullable<DataTableColumnHeaderProps<TData, TValue>["filterOptions"]>;
}) {
    const filterValue = column.getFilterValue();
    const selected = Array.isArray(filterValue) ? filterValue.map(String) : [];
    const selectedKeys = new Set(selected);

    const toggleFilter = (option: string) => {
        const next = selected.includes(option) ? selected.filter((x) => x !== option) : [...selected, option];
        column.setFilterValue(next.length > 0 ? next : undefined);
    };

    return (
        <DropdownMenu>
            <DropdownMenuTrigger asChild>
                <Button
                    variant="ghost"
                    size="sm"
                    aria-label="Filter options"
                    className="-ml-2 h-7 gap-1 px-2 text-label-12 font-medium text-muted-foreground data-[state=open]:bg-accent"
                >
                    {selected.length === 0 ? <FilterIcon /> : <FilterX />}
                </Button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="start">
                <DropdownMenuLabel>Filter options</DropdownMenuLabel>
                {filterOptions.map((option) => {
                    const key = `${option.accessorKey}_${option.filterLabel}`;
                    return (
                        <DropdownMenuCheckboxItem
                            key={key}
                            checked={selectedKeys.has(key)}
                            onSelect={(event) => event.preventDefault()}
                            onCheckedChange={() => toggleFilter(key)}
                        >
                            {option.filterLabel}
                        </DropdownMenuCheckboxItem>
                    );
                })}
                <DropdownMenuSeparator />
                <DropdownMenuItem onClick={() => column.setFilterValue(undefined)}>
                    <Trash2 className="mr-1 h-3.5 w-3.5 text-muted-foreground/70" /> Clear filters
                </DropdownMenuItem>
            </DropdownMenuContent>
        </DropdownMenu>
    );
}

import { DropdownMenuTrigger } from "@radix-ui/react-dropdown-menu";
import { IconAdjustmentsHorizontal as MixerHorizontalIcon } from "@tabler/icons-react";
import type { ReactTable } from "@tanstack/react-table";
import type { DataTableFeatures } from "@/web/components/custom/simple-data-table";
import { Button } from "./button";
import {
    DropdownMenu,
    DropdownMenuCheckboxItem,
    DropdownMenuContent,
    DropdownMenuLabel,
    DropdownMenuSeparator,
} from "./dropdown-menu";

interface DataTableViewOptionsProps<TData extends object> {
    table: ReactTable<DataTableFeatures, TData>;
}

export function DataTableViewOptions<TData extends object>({ table }: DataTableViewOptionsProps<TData>) {
    return (
        <DropdownMenu>
            <DropdownMenuTrigger asChild>
                <Button variant="outline" size="sm" className="ml-auto hidden h-8 lg:flex">
                    <MixerHorizontalIcon className="mr-2 h-4 w-4" />
                    View
                </Button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end" className="w-[150px]">
                <DropdownMenuLabel>Columns</DropdownMenuLabel>
                <DropdownMenuSeparator />
                {table
                    .getAllColumns()
                    .filter((column) => typeof column.accessorFn !== "undefined" && column.getCanHide())
                    .map((column) => {
                        return (
                            <DropdownMenuCheckboxItem
                                key={column.id}
                                checked={column.getIsVisible()}
                                onCheckedChange={(value) => column.toggleVisibility(!!value)}
                            >
                                {"headerName" in column.columnDef && typeof column.columnDef.headerName === "string"
                                    ? column.columnDef.headerName
                                    : column.id}
                            </DropdownMenuCheckboxItem>
                        );
                    })}
            </DropdownMenuContent>
        </DropdownMenu>
    );
}

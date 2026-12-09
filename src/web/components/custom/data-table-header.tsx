import { TableHead, TableHeader, TableRow } from "@/web/components/ui/table";

export function DataTableHeader({
    columns,
    className,
}: {
    columns: readonly (string | { label?: string; className?: string; srOnly?: boolean })[];
    className?: string;
}) {
    return (
        <TableHeader className={className}>
            <TableRow>
                {columns.map((column) => {
                    const heading = typeof column === "string" ? { label: column } : column;
                    return (
                        <TableHead key={heading.label} className={heading.className}>
                            {heading.srOnly ? <span className="sr-only">{heading.label}</span> : heading.label}
                        </TableHead>
                    );
                })}
            </TableRow>
        </TableHeader>
    );
}

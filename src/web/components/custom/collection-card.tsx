import type { ReactNode } from "react";
import { Card, CardContent, CardDescription, CardFooter, CardHeader, CardTitle } from "@/web/components/ui/card";
import { cn } from "@/web/lib/utils/utils";

/**
 * A card that owns one list. With rows it shows the table under its header; with none it
 * collapses to a single line — title, the empty sentence, and the add action — so an
 * unconfigured App never renders column headers over a "0 items" caption.
 *
 * The add action always sits in the header slot, so every list adds from the same corner.
 */
export function CollectionCard({
    title,
    titleAccessory,
    description,
    empty,
    count,
    action,
    notice,
    children,
    footer,
    className,
}: {
    title: string;
    /** Beside the title, such as the mark of a list fastploy.yaml sets. */
    titleAccessory?: ReactNode;
    description: ReactNode;
    /** Replaces the description when there are no rows. */
    empty: ReactNode;
    count: number;
    action?: ReactNode;
    /** A line under the description that stays with or without rows, such as why the list is locked. */
    notice?: ReactNode;
    children: ReactNode;
    /** Below the list. Only shown with rows. */
    footer?: ReactNode;
    className?: string;
}) {
    const isEmpty = count === 0;
    return (
        <Card className={className}>
            <CardHeader actions={action || undefined} className={cn(isEmpty && "pb-6")}>
                <CardTitle className={cn(titleAccessory && "flex items-center gap-2")}>
                    {title}
                    {titleAccessory}
                </CardTitle>
                <CardDescription>{isEmpty ? empty : description}</CardDescription>
                {notice}
            </CardHeader>
            {!isEmpty && <CardContent>{children}</CardContent>}
            {!isEmpty && footer && <CardFooter className="border-t pt-4">{footer}</CardFooter>}
        </Card>
    );
}

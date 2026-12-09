import { Slot } from "@radix-ui/react-slot";
import { cva, type VariantProps } from "class-variance-authority";
import * as React from "react";
import { cn } from "@/web/lib/utils/utils";

/**
 * A row inside a bordered or divided list. Shares `TableCell`'s px-3 inset so a hand-built list and a real table line
 * up on the same grid.
 */
const listRowVariants = cva("flex items-center gap-3", {
    variants: {
        density: {
            /** Matches TableCell. The default for anything list-shaped. */
            default: "px-3 py-3",
            /** For rows that carry a title and a subtitle. */
            comfortable: "px-3 py-3",
        },
        interactive: {
            true: "transition-colors hover:bg-muted/40",
            false: "",
        },
    },
    defaultVariants: {
        density: "default",
        interactive: false,
    },
});

interface ListRowProps extends React.HTMLAttributes<HTMLDivElement>, VariantProps<typeof listRowVariants> {
    /** Render the row as its only child, e.g. a Link, keeping the row's rhythm. */
    asChild?: boolean;
}

const ListRow = React.forwardRef<HTMLDivElement, ListRowProps>(
    ({ className, density, interactive, asChild = false, ...props }, ref) => {
        const Comp = asChild ? Slot : "div";
        return <Comp ref={ref} className={cn(listRowVariants({ density, interactive }), className)} {...props} />;
    },
);
ListRow.displayName = "ListRow";

const ListRowGroup = React.forwardRef<HTMLDivElement, React.HTMLAttributes<HTMLDivElement>>(
    ({ className, ...props }, ref) => (
        <div ref={ref} className={cn("divide-y rounded-lg border", className)} {...props} />
    ),
);
ListRowGroup.displayName = "ListRowGroup";

/**
 * On a row's main link: the whole row opens it, so a row is one tap target. The row needs
 * `relative`; other controls in it sit above the link with `relative z-raised`.
 */
const LIST_ROW_LINK = "after:absolute after:inset-0 after:content-['']";

export { LIST_ROW_LINK, ListRow, ListRowGroup };

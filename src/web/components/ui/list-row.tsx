import { Slot } from "@radix-ui/react-slot";
import { cva, type VariantProps } from "class-variance-authority";
import * as React from "react";
import { cn } from "@/web/lib/utils/utils";

/** A row of a hairline-split list (the design's `.row`: 48px tall, 14px in). */
const listRowVariants = cva("row", {
    variants: {
        density: {
            default: "",
            /** For rows that carry a title and a subtitle. */
            comfortable: "",
        },
        interactive: {
            true: "clickable",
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
    ({ className, ...props }, ref) => <div ref={ref} className={cn("list-group", className)} {...props} />,
);
ListRowGroup.displayName = "ListRowGroup";

/**
 * On a row's main link: the whole row opens it, so a row is one tap target. The row needs
 * `relative`; other controls in it sit above the link with `relative z-raised`.
 */
const LIST_ROW_LINK = "after:absolute after:inset-0 after:content-['']";

export { LIST_ROW_LINK, ListRow, ListRowGroup };

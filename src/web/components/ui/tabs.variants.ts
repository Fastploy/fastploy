import { cva } from "class-variance-authority";

/** The looks of tab lists and their triggers, shared with SegmentedControl, which looks like segmented tabs. */
export const tabsListVariants = cva("text-muted-foreground", {
    variants: {
        variant: {
            // Page-level tabs: flat row with a bottom hairline.
            underline: "flex min-h-9 w-full items-center justify-start gap-6 border-b bg-transparent",
            // Keep the active pill concentric with the padded outer track.
            segmented: "inline-flex h-9 items-center justify-center gap-1 rounded-lg border bg-card p-1",
        },
    },
    defaultVariants: {
        variant: "underline",
    },
});

export const tabsTriggerVariants = cva(
    "inline-flex items-center justify-center gap-2 whitespace-nowrap ring-offset-background transition-colors focus-visible:focus-ring disabled:pointer-events-none disabled:opacity-50 [&_svg]:size-3.5 [&_svg]:shrink-0",
    {
        variants: {
            variant: {
                underline:
                    "relative min-h-9 border-b-2 border-transparent px-0 pb-2 pt-1 text-label-14 hover:text-foreground data-[state=active]:border-foreground data-[state=active]:text-foreground",
                segmented:
                    "h-full rounded-inner px-3 text-label-13 hover:text-foreground data-[state=active]:bg-accent data-[state=active]:text-foreground data-[state=active]:shadow-sm",
            },
        },
        defaultVariants: {
            variant: "underline",
        },
    },
);

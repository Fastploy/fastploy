import * as SheetPrimitive from "@radix-ui/react-dialog";
import { IconX as X } from "@tabler/icons-react";
import { cva, type VariantProps } from "class-variance-authority";
import * as React from "react";

import { focusPanelOnOpen, SCRIM_CLASS } from "@/web/components/ui/overlay";
import { cn } from "@/web/lib/utils/utils";

const Sheet = SheetPrimitive.Root;

const SheetTrigger = SheetPrimitive.Trigger;

const SheetPortal = SheetPrimitive.Portal;

const SheetOverlay = React.forwardRef<
    React.ElementRef<typeof SheetPrimitive.Overlay>,
    React.ComponentPropsWithoutRef<typeof SheetPrimitive.Overlay>
>(({ className, ...props }, ref) => (
    <SheetPrimitive.Overlay className={cn(SCRIM_CLASS, className)} {...props} ref={ref} />
));
SheetOverlay.displayName = SheetPrimitive.Overlay.displayName;

const SHEET_SIZES = {
    sm: "md:max-w-[420px]",
    md: "md:max-w-[560px]",
    lg: "md:max-w-[760px]",
    xl: "md:max-w-[1000px]",
} as const;

type SheetSize = keyof typeof SHEET_SIZES;

const sheetVariants = cva(
    "fixed z-dialog flex flex-col overflow-hidden bg-card shadow-xl transition ease-standard data-[state=open]:animate-in data-[state=closed]:animate-out data-[state=closed]:duration-base data-[state=open]:duration-slow",
    {
        variants: {
            side: {
                top: "inset-x-0 top-0 max-h-[92dvh] border-b data-[state=closed]:slide-out-to-top data-[state=open]:slide-in-from-top",
                bottom: "inset-x-0 bottom-0 max-h-[92dvh] border-t data-[state=closed]:slide-out-to-bottom data-[state=open]:slide-in-from-bottom",
                left: "inset-y-0 left-0 h-full w-full border-r data-[state=closed]:slide-out-to-left data-[state=open]:slide-in-from-left",
                right: "inset-y-0 right-0 h-full w-full border-l data-[state=closed]:slide-out-to-right data-[state=open]:slide-in-from-right",
            },
        },
        defaultVariants: {
            side: "right",
        },
    },
);

interface SheetContentProps
    extends React.ComponentPropsWithoutRef<typeof SheetPrimitive.Content>,
        VariantProps<typeof sheetVariants> {
    size?: SheetSize;
}

const SheetContent = React.forwardRef<React.ElementRef<typeof SheetPrimitive.Content>, SheetContentProps>(
    ({ side = "right", size = "md", className, children, onOpenAutoFocus, ...props }, ref) => {
        const isHorizontal = side === "left" || side === "right";
        return (
            <SheetPortal>
                <SheetOverlay />
                <SheetPrimitive.Content
                    ref={ref}
                    onOpenAutoFocus={(event) => focusPanelOnOpen(event, onOpenAutoFocus)}
                    className={cn(
                        sheetVariants({ side }),
                        "outline-none",
                        isHorizontal && SHEET_SIZES[size],
                        className,
                    )}
                    {...props}
                >
                    {children}
                </SheetPrimitive.Content>
            </SheetPortal>
        );
    },
);
SheetContent.displayName = SheetPrimitive.Content.displayName;

interface SheetHeaderProps extends React.HTMLAttributes<HTMLDivElement> {
    leading?: React.ReactNode;
    actions?: React.ReactNode;
    hideClose?: boolean;
}

const SheetHeader = ({ className, leading, actions, hideClose, children, ...props }: SheetHeaderProps) => (
    <div className={cn("flex shrink-0 items-start gap-3 px-6 pb-4 pt-6", className)} {...props}>
        {leading && <div className="flex shrink-0 items-center pt-1">{leading}</div>}
        <div className="min-w-0 flex-1 space-y-1">{children}</div>
        {actions && <div className="flex shrink-0 items-center gap-1">{actions}</div>}
        {!hideClose && (
            <SheetPrimitive.Close className="-mr-2 -mt-1 flex size-8 shrink-0 items-center justify-center rounded-control text-muted-foreground transition-colors duration-fast hover:bg-surface-hover hover:text-foreground focus-visible:focus-ring disabled:pointer-events-none">
                <X className="size-4" />
                <span className="sr-only">Close</span>
            </SheetPrimitive.Close>
        )}
    </div>
);
SheetHeader.displayName = "SheetHeader";

// min-h-0 lets this flex child shrink so only the body scrolls.
const SheetBody = ({ className, ...props }: React.HTMLAttributes<HTMLDivElement>) => (
    <div className={cn("min-h-0 flex-1 overflow-y-auto border-y px-6 py-6", className)} {...props} />
);
SheetBody.displayName = "SheetBody";

const SheetFooter = ({ className, ...props }: React.HTMLAttributes<HTMLDivElement>) => (
    <div
        className={cn(
            "flex shrink-0 flex-col-reverse gap-2 px-6 pb-6 pt-4 md:flex-row md:items-center md:justify-end",
            className,
        )}
        {...props}
    />
);
SheetFooter.displayName = "SheetFooter";

const SheetTitle = React.forwardRef<
    React.ElementRef<typeof SheetPrimitive.Title>,
    React.ComponentPropsWithoutRef<typeof SheetPrimitive.Title>
>(({ className, ...props }, ref) => (
    <SheetPrimitive.Title ref={ref} className={cn("text-heading-16 text-foreground", className)} {...props} />
));
SheetTitle.displayName = SheetPrimitive.Title.displayName;

const SheetDescription = React.forwardRef<
    React.ElementRef<typeof SheetPrimitive.Description>,
    React.ComponentPropsWithoutRef<typeof SheetPrimitive.Description>
>(({ className, ...props }, ref) => (
    <SheetPrimitive.Description ref={ref} className={cn("text-copy-14 text-muted-foreground", className)} {...props} />
));
SheetDescription.displayName = SheetPrimitive.Description.displayName;

export { Sheet, SheetBody, SheetContent, SheetDescription, SheetFooter, SheetHeader, SheetTitle, SheetTrigger };

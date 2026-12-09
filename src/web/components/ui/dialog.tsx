import * as DialogPrimitive from "@radix-ui/react-dialog";
import { IconX as X } from "@tabler/icons-react";
import * as React from "react";

import { focusPanelOnOpen, SCRIM_CLASS } from "@/web/components/ui/overlay";
import { cn } from "@/web/lib/utils/utils";

const Dialog = DialogPrimitive.Root;

const DialogTrigger = DialogPrimitive.Trigger;

const DialogPortal = DialogPrimitive.Portal;

const DialogOverlay = React.forwardRef<
    React.ElementRef<typeof DialogPrimitive.Overlay>,
    React.ComponentPropsWithoutRef<typeof DialogPrimitive.Overlay>
>(({ className, ...props }, ref) => (
    <DialogPrimitive.Overlay ref={ref} className={cn(SCRIM_CLASS, className)} {...props} />
));
DialogOverlay.displayName = DialogPrimitive.Overlay.displayName;

/**
 * Modal width scale, so two dialogs doing the same job are the same size.
 *
 *   sm    confirmations, single field
 *   md    standard form (the default)
 *   lg    multi-column or multi-section form
 *   xl    tables and pickers
 *   full  logs, terminals, editors
 */
const DIALOG_SIZES = {
    sm: "max-w-[420px]",
    md: "max-w-[560px]",
    lg: "max-w-[760px]",
    xl: "max-w-[1000px]",
    full: "max-w-[1300px]",
} as const;

type DialogSize = keyof typeof DIALOG_SIZES;

const DialogContent = React.forwardRef<
    React.ElementRef<typeof DialogPrimitive.Content>,
    React.ComponentPropsWithoutRef<typeof DialogPrimitive.Content> & { size?: DialogSize }
>(({ className, children, size = "md", onOpenAutoFocus, ...props }, ref) => (
    <DialogPortal>
        <DialogOverlay />
        <DialogPrimitive.Content
            ref={ref}
            onOpenAutoFocus={(event) => focusPanelOnOpen(event, onOpenAutoFocus)}
            className={cn(
                "fixed left-[50%] top-[50%] z-dialog isolate flex max-h-[calc(100dvh-4rem)] w-[calc(100%-2rem)] translate-x-[-50%] translate-y-[-50%] flex-col overflow-hidden rounded-xl border bg-card shadow-xl outline-none",
                DIALOG_SIZES[size],
                className,
            )}
            {...props}
        >
            {children}
        </DialogPrimitive.Content>
    </DialogPortal>
));
DialogContent.displayName = DialogPrimitive.Content.displayName;

interface DialogHeaderProps extends React.HTMLAttributes<HTMLDivElement> {
    leading?: React.ReactNode;
    actions?: React.ReactNode;
    hideClose?: boolean;
}

const DialogHeader = ({ className, leading, actions, hideClose, children, ...props }: DialogHeaderProps) => (
    <div className={cn("flex shrink-0 items-start gap-3 px-6 pb-4 pt-6", className)} {...props}>
        {leading && <div className="flex shrink-0 items-center pt-1">{leading}</div>}
        <div className="min-w-0 flex-1 space-y-1">{children}</div>
        {actions && <div className="flex shrink-0 items-center gap-1">{actions}</div>}
        {!hideClose && (
            <DialogPrimitive.Close className="-mr-2 -mt-1 flex size-8 shrink-0 items-center justify-center rounded-control text-muted-foreground transition-colors duration-fast hover:bg-surface-hover hover:text-foreground focus-visible:focus-ring disabled:pointer-events-none">
                <X className="size-4" />
                <span className="sr-only">Close</span>
            </DialogPrimitive.Close>
        )}
    </div>
);
DialogHeader.displayName = "DialogHeader";

// min-h-0 lets this flex child shrink so only the body scrolls.
const DialogBody = ({ className, ...props }: React.HTMLAttributes<HTMLDivElement>) => (
    <div className={cn("min-h-0 flex-1 overflow-y-auto border-y px-6 py-6", className)} {...props} />
);
DialogBody.displayName = "DialogBody";

const DialogFooter = ({ className, ...props }: React.HTMLAttributes<HTMLDivElement>) => (
    <div
        className={cn(
            "flex shrink-0 flex-col-reverse gap-2 px-6 pb-6 pt-4 md:flex-row md:items-center md:justify-end",
            className,
        )}
        {...props}
    />
);
DialogFooter.displayName = "DialogFooter";

const DialogTitle = React.forwardRef<
    React.ElementRef<typeof DialogPrimitive.Title>,
    React.ComponentPropsWithoutRef<typeof DialogPrimitive.Title>
>(({ className, ...props }, ref) => (
    <DialogPrimitive.Title ref={ref} className={cn("text-heading-16", className)} {...props} />
));
DialogTitle.displayName = DialogPrimitive.Title.displayName;

const DialogDescription = React.forwardRef<
    HTMLDivElement,
    React.ComponentPropsWithoutRef<typeof DialogPrimitive.Description>
>(({ children, className, ...props }, ref) => (
    <DialogPrimitive.Description {...props} asChild>
        <div ref={ref} className={cn("text-copy-14 text-muted-foreground", className)}>
            {children}
        </div>
    </DialogPrimitive.Description>
));
DialogDescription.displayName = DialogPrimitive.Description.displayName;

export { Dialog, DialogBody, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle, DialogTrigger };

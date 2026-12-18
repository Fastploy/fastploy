import { IconX } from "@tabler/icons-react";
import { cva, type VariantProps } from "class-variance-authority";
import * as React from "react";
import { cn } from "@/web/lib/utils/utils";

// A message in a block of its own: a grouped surface, or the soft tint of its state, never a red frame.
const alertVariants = cva(
    "relative w-full rounded-xl p-4 text-copy-13 [&>svg~*]:pl-6 [&>svg]:absolute [&>svg]:left-4 [&>svg]:top-4 [&>svg]:size-4 [&>svg]:text-ink-3",
    {
        variants: {
            variant: {
                default: "bg-surface text-ink shadow-hairline",
                destructive: "bg-danger-soft text-danger-text [&>svg]:text-danger-text",
                // Needs attention, but nothing is broken yet.
                warning: "bg-warn-soft text-ink [&>svg]:text-warn-text",
            },
        },
        defaultVariants: {
            variant: "default",
        },
    },
);

/** `onDismiss` adds the X in the top corner, for a notice about something that ended. */
const Alert = React.forwardRef<
    HTMLDivElement,
    React.HTMLAttributes<HTMLDivElement> & VariantProps<typeof alertVariants> & { onDismiss?: () => void }
>(({ className, variant, onDismiss, children, ...props }, ref) => (
    <div ref={ref} role="alert" className={cn(alertVariants({ variant }), onDismiss && "pr-8", className)} {...props}>
        {onDismiss && <AlertDismiss onDismiss={onDismiss} className="absolute top-3 right-2" />}
        {children}
    </div>
));
Alert.displayName = "Alert";

const AlertTitle = React.forwardRef<HTMLParagraphElement, React.HTMLAttributes<HTMLHeadingElement>>(
    ({ className, ...props }, ref) => <h5 ref={ref} className={cn("mb-1 font-medium", className)} {...props} />,
);
AlertTitle.displayName = "AlertTitle";

const AlertDescription = React.forwardRef<HTMLParagraphElement, React.HTMLAttributes<HTMLParagraphElement>>(
    ({ className, ...props }, ref) => <div ref={ref} className={cn("text-copy-13", className)} {...props} />,
);
AlertDescription.displayName = "AlertDescription";

/** The X that dismisses a notice about something that ended, as each toast has: the same glyph and name. */
function AlertDismiss({ onDismiss, className }: { onDismiss: () => void; className?: string }) {
    return (
        <button
            type="button"
            aria-label="Dismiss"
            title="Dismiss"
            className={cn("icon-btn xs focus-visible:focus-ring", className)}
            onClick={onDismiss}
        >
            <IconX aria-hidden="true" />
        </button>
    );
}

export { Alert, AlertDescription, AlertDismiss, AlertTitle };

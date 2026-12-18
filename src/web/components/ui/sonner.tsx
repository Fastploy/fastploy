import {
    IconAlertCircleFilled,
    IconAlertTriangleFilled,
    IconCircleCheckFilled,
    IconInfoCircleFilled,
    IconX,
} from "@tabler/icons-react";
import { Toaster as Sonner } from "sonner";
import { Loader } from "@/web/components/ui/loader";

type ToasterProps = React.ComponentProps<typeof Sonner>;

/**
 * Toasts are the design's glass `.toast` (design-components.css): Sonner keeps the stacking, swiping and timing, and
 * draws nothing of its own, so the look follows the theme's tokens.
 */
const Toaster = ({ ...props }: ToasterProps) => {
    return (
        <Sonner
            className="toaster"
            // The design's stack: 20px in from the corner at every width, each toast with its own Dismiss button.
            offset={20}
            mobileOffset={20}
            // Listed one above the other, 8px apart, never collapsed behind the newest: each toast is as wide as its
            // words, so a wider one behind a narrower one would stick out with its text squeezed.
            expand
            gap={8}
            closeButton
            icons={{
                success: <IconCircleCheckFilled />,
                info: <IconInfoCircleFilled />,
                warning: <IconAlertTriangleFilled />,
                error: <IconAlertCircleFilled />,
                loading: <Loader />,
                close: <IconX />,
            }}
            toastOptions={{
                unstyled: true,
                closeButtonAriaLabel: "Dismiss",
                classNames: {
                    toast: "toast",
                    description: "toast-description",
                    actionButton: "btn btn-xs btn-primary",
                    cancelButton: "btn btn-xs btn-ghost",
                    closeButton: "toast-close icon-btn xs",
                },
            }}
            {...props}
        />
    );
};

export { Toaster };

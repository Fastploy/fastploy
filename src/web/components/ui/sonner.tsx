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

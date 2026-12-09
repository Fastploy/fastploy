import {
    IconAlertCircleFilled,
    IconAlertTriangleFilled,
    IconCircleCheckFilled,
    IconInfoCircleFilled,
    IconX,
} from "@tabler/icons-react";
import { Toaster as Sonner } from "sonner";
import { Spinner } from "@/web/components/ui/spinner";

type ToasterProps = React.ComponentProps<typeof Sonner>;

const Toaster = ({ ...props }: ToasterProps) => {
    return (
        <Sonner
            theme="dark"
            className="toaster group"
            icons={{
                success: <IconCircleCheckFilled className="size-5" />,
                info: <IconInfoCircleFilled className="size-5" />,
                warning: <IconAlertTriangleFilled className="size-5" />,
                error: <IconAlertCircleFilled className="size-5" />,
                loading: <Spinner />,
                close: <IconX className="size-4" />,
            }}
            toastOptions={{
                classNames: {
                    toast: "group toast group-[.toaster]:bg-background group-[.toaster]:text-foreground group-[.toaster]:border-border group-[.toaster]:shadow-lg",
                    description: "group-[.toast]:text-muted-foreground",
                    actionButton: "group-[.toast]:bg-primary group-[.toast]:text-primary-foreground",
                    cancelButton: "group-[.toast]:bg-muted group-[.toast]:text-muted-foreground",
                },
            }}
            {...props}
        />
    );
};

export { Toaster };

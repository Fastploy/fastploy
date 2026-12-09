import type { ComponentProps, ReactNode } from "react";
import type { FieldValues } from "react-hook-form";
import {
    Dialog,
    DialogContent,
    DialogDescription,
    DialogHeader,
    DialogTitle,
    DialogTrigger,
} from "@/web/components/ui/dialog";
import { ActionForm, type ActionFormBaseProps, type Submit } from "./action-form";

export function ActionFormDialog<TValues extends FieldValues, TContext, TOutput>({
    trigger,
    open,
    onOpenChange,
    title,
    description,
    size,
    ...formProps
}: Omit<ActionFormBaseProps<TValues, TContext, TOutput>, "title"> &
    Submit<TOutput> & {
        /** Omit it and control `open` to open the dialog from elsewhere. */
        trigger?: ReactNode;
        open: boolean;
        onOpenChange: (open: boolean) => void;
        title: ReactNode;
        description?: ReactNode;
        size?: ComponentProps<typeof DialogContent>["size"];
    }) {
    return (
        <Dialog open={open} onOpenChange={onOpenChange}>
            {trigger && <DialogTrigger asChild>{trigger}</DialogTrigger>}
            <DialogContent size={size}>
                <DialogHeader>
                    <DialogTitle>{title}</DialogTitle>
                    {description !== undefined && <DialogDescription>{description}</DialogDescription>}
                </DialogHeader>
                <ActionForm {...formProps} />
            </DialogContent>
        </Dialog>
    );
}

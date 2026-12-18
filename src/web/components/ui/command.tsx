import type { DialogProps } from "@radix-ui/react-dialog";
import * as DialogPrimitive from "@radix-ui/react-dialog";
import { IconSearchFilled as Search } from "@tabler/icons-react";
import { Command as CommandPrimitive } from "cmdk";
import * as React from "react";
import { Dialog, DialogOverlay, DialogPortal, DialogTitle } from "@/web/components/ui/dialog";
import { commandFilter } from "@/web/lib/utils/command-filter.utils";
import { cn } from "@/web/lib/utils/utils";

const Command = React.forwardRef<
    React.ElementRef<typeof CommandPrimitive>,
    React.ComponentPropsWithoutRef<typeof CommandPrimitive>
>(({ className, ...props }, ref) => (
    <CommandPrimitive
        ref={ref}
        className={cn("flex h-full w-full flex-col overflow-hidden text-copy-13 text-ink", className)}
        filter={commandFilter}
        {...props}
    />
));
Command.displayName = CommandPrimitive.displayName;

interface CommandDialogProps extends DialogProps {
    /** What a screen reader announces as the dialog's name; the dialog shows no title of its own. */
    title: string;
    /** `false` when the caller filters and orders the items itself. */
    shouldFilter?: boolean;
    /** The line under the list, such as the keys that move and open. */
    footer?: React.ReactNode;
    /** The item the keyboard is on, when the caller decides which one that is. */
    value?: string;
    onValueChange?: (value: string) => void;
}

/** The design's ⌘K palette: a glass panel high on the screen, over the dialogs' scrim. */
const CommandDialog = ({
    children,
    title,
    shouldFilter,
    footer,
    value,
    onValueChange,
    ...props
}: CommandDialogProps) => {
    return (
        <Dialog {...props}>
            <DialogPortal>
                <DialogOverlay />
                <DialogPrimitive.Content
                    aria-describedby={undefined}
                    className="palette fixed left-1/2 top-[12vh] z-dialog -translate-x-1/2 outline-none"
                >
                    <DialogTitle className="sr-only">{title}</DialogTitle>
                    <Command label={title} shouldFilter={shouldFilter} value={value} onValueChange={onValueChange}>
                        {children}
                    </Command>
                    {footer}
                </DialogPrimitive.Content>
            </DialogPortal>
        </Dialog>
    );
};

/** A search field on top of a list: the menu's filter, or the palette's own tall field inside the palette. */
const CommandInput = React.forwardRef<
    React.ElementRef<typeof CommandPrimitive.Input>,
    React.ComponentPropsWithoutRef<typeof CommandPrimitive.Input> & { trailing?: React.ReactNode }
>(({ className, trailing, ...props }, ref) => (
    <div className="menu-search" cmdk-input-wrapper="">
        <Search aria-hidden className="size-3.5 shrink-0" />
        <CommandPrimitive.Input
            ref={ref}
            data-autofocus=""
            className={cn("disabled:cursor-not-allowed disabled:opacity-50", className)}
            {...props}
        />
        {trailing}
    </div>
));

CommandInput.displayName = CommandPrimitive.Input.displayName;

const CommandList = React.forwardRef<
    React.ElementRef<typeof CommandPrimitive.List>,
    React.ComponentPropsWithoutRef<typeof CommandPrimitive.List>
>(({ className, ...props }, ref) => (
    <CommandPrimitive.List
        ref={ref}
        className={cn("max-h-[340px] overflow-y-auto overflow-x-hidden", className)}
        {...props}
    />
));

CommandList.displayName = CommandPrimitive.List.displayName;

const CommandEmpty = React.forwardRef<
    React.ElementRef<typeof CommandPrimitive.Empty>,
    React.ComponentPropsWithoutRef<typeof CommandPrimitive.Empty>
>((props, ref) => <CommandPrimitive.Empty ref={ref} className="menu-empty" {...props} />);

CommandEmpty.displayName = CommandPrimitive.Empty.displayName;

/** A group of the list, under its heading in the menus' label style. */
const CommandGroup = React.forwardRef<
    React.ElementRef<typeof CommandPrimitive.Group>,
    React.ComponentPropsWithoutRef<typeof CommandPrimitive.Group>
>(({ className, ...props }, ref) => (
    <CommandPrimitive.Group ref={ref} className={cn("command-group", className)} {...props} />
));

CommandGroup.displayName = CommandPrimitive.Group.displayName;

/** A row of the list: the design's menu item, lit while the keyboard or the pointer is on it. */
const CommandItem = React.forwardRef<
    React.ElementRef<typeof CommandPrimitive.Item>,
    React.ComponentPropsWithoutRef<typeof CommandPrimitive.Item>
>(({ className, ...props }, ref) => (
    <CommandPrimitive.Item ref={ref} className={cn("menu-item", className)} {...props} />
));

CommandItem.displayName = CommandPrimitive.Item.displayName;

export { Command, CommandDialog, CommandEmpty, CommandGroup, CommandInput, CommandItem, CommandList };

import { cn } from "@/web/lib/utils/utils";

/** A key to press, such as ⌘K or the P of `G` then `P`, as a keycap. */
function Kbd({ className, ...props }: React.ComponentProps<"kbd">) {
    return (
        <kbd
            className={cn(
                "pointer-events-none inline-flex h-5 min-w-5 items-center justify-center rounded-chip bg-surface-active px-1 font-sans text-label-12 text-muted-foreground",
                className,
            )}
            {...props}
        />
    );
}

export { Kbd };

import { cn } from "@/web/lib/utils/utils";

/** A key to press, such as ⌘K or the P of `G` then `P`, as a keycap. */
function Kbd({ className, ...props }: React.ComponentProps<"kbd">) {
    return (
        <kbd
            className={cn(
                "pointer-events-none inline-flex h-5 min-w-5 items-center justify-center rounded-xs bg-control px-1 font-mono text-label-11 text-ink-3 shadow-kbd",
                className,
            )}
            {...props}
        />
    );
}

export { Kbd };

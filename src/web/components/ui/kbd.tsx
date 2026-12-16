import { cn } from "@/web/lib/utils/utils";

/** A key to press, such as ⌘K or the P of `G` then `P`, as the design's keycap (`.kbd`). */
function Kbd({ className, ...props }: React.ComponentProps<"kbd">) {
    return <kbd className={cn("kbd", className)} {...props} />;
}

export { Kbd };

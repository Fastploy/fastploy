import { IconSearchFilled as Search } from "@tabler/icons-react";
import * as React from "react";
import { cn } from "@/web/lib/utils/utils";

const SearchInput = React.forwardRef<
    HTMLInputElement,
    Omit<React.ComponentProps<"input">, "type"> & { containerClassName?: string }
>(({ className, containerClassName, ...props }, ref) => (
    <div
        className={cn(
            "flex h-[var(--control-height)] w-full items-center gap-2 rounded-field border border-input bg-input-surface px-3 transition-colors duration-fast focus-within:border-ring focus-within:ring-1 focus-within:ring-ring",
            containerClassName,
        )}
    >
        <Search size={16} aria-hidden="true" className="size-4 shrink-0 text-muted-foreground" />
        <input
            ref={ref}
            type="search"
            className={cn(
                "h-full min-w-0 flex-1 bg-transparent text-copy-14 text-foreground outline-none placeholder:text-tertiary disabled:cursor-not-allowed disabled:opacity-50 [&::-webkit-search-cancel-button]:appearance-none",
                className,
            )}
            {...props}
        />
    </div>
));
SearchInput.displayName = "SearchInput";

export { SearchInput };

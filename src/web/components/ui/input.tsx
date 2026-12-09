import * as React from "react";

import { cn } from "@/web/lib/utils/utils";

const Input = React.forwardRef<HTMLInputElement, React.ComponentProps<"input">>(
    ({ className, type, ...props }, ref) => {
        return (
            <input
                type={type}
                className={cn(
                    "flex h-[var(--control-height)] w-full rounded-field border border-input bg-input-surface px-3 py-1 text-copy-13 ring-offset-background transition-colors file:border-0 file:bg-transparent file:text-button-14 file:text-foreground placeholder:text-tertiary focus-visible:border-ring focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring disabled:cursor-not-allowed disabled:opacity-50",
                    className,
                )}
                ref={ref}
                {...props}
            />
        );
    },
);
Input.displayName = "Input";

export { Input };

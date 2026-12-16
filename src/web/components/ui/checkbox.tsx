import * as CheckboxPrimitive from "@radix-ui/react-checkbox";
import * as React from "react";

import { cn } from "@/web/lib/utils/utils";

const Checkbox = React.forwardRef<
    React.ElementRef<typeof CheckboxPrimitive.Root>,
    React.ComponentPropsWithoutRef<typeof CheckboxPrimitive.Root>
>(({ className, ...props }, ref) => (
    <CheckboxPrimitive.Root
        ref={ref}
        className={cn(
            // The design's `.check`: the light fill with its tick drawn in CSS when checked.
            "check peer focus-visible:focus-ring",
            className,
        )}
        {...props}
    />
));
Checkbox.displayName = CheckboxPrimitive.Root.displayName;

export { Checkbox };

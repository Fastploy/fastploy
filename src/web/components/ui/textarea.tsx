import * as React from "react";

import { cn } from "@/web/lib/utils/utils";

interface TextareaProps extends React.TextareaHTMLAttributes<HTMLTextAreaElement> {}

const Textarea = React.forwardRef<HTMLTextAreaElement, TextareaProps>(({ className, ...props }, ref) => {
    return <textarea className={cn("textarea", className)} ref={ref} {...props} />;
});
Textarea.displayName = "Textarea";

export { Textarea };
